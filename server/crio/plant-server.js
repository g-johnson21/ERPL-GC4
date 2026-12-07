/**
 * plant-server.js — the existing JS physics simulators, served to a controller.
 *
 * `--driver=crio-sim` runs the real Python controller on this laptop. Its
 * `plant` I/O backend (crio/controller/io/plant.py) is a stand-in for the C
 * Series modules: it sends valve states here and gets sensor readings back.
 * This wraps SimulatorDriver / MoeSimulatorDriver (chosen by `meta.simModel`,
 * unchanged) so the controller runs against the same physics the legacy
 * simulator driver does.
 *
 * PLANT PROTOCOL (private to this pair, not part of PROTOCOL.md)
 *   TCP on a local port, newline-delimited JSON, the same framing as the GC
 *   link. This side listens; the controller connects. One controller at a time
 *   drives the plant; a second connection is refused.
 *
 *   controller -> plant
 *     {"op":"hello","id":0,"args":{"node":"gse","client":"controller"}}
 *         first message. Reply:
 *     {"re":0,"ok":true,"result":{"plant":"simulator","model":"draco","rateHz":100,
 *        "valves":[{"id","safeState","requiresArm","momentary","momentaryMs"}],
 *        "sensors":["PT1",...]}}
 *         The valve and sensor tables are what the controller needs to set
 *         itself up until stand bundles exist (migration plan Phase 2). The
 *         plant is the one that knows them, because it was built from the same
 *         stand config GC loaded.
 *
 *     {"op":"valves","args":{"valves":{"SV-LOXBB":"open", ...},"arm":true}}
 *         the complete output image, with no reply. Sent when it changes and
 *         every 250 ms regardless, so a lost frame heals itself. Only valves
 *         whose state differs from what the plant last applied are touched.
 *         `arm` is the controller's ARM relay output. The relay powers every
 *         valve coil: with `arm` false the plant applies every valve's
 *         DE-ENERGIZED state (open if normallyOpen, else closed) whatever the
 *         image says, and takes the image up again when `arm` is true. A
 *         message without `arm` leaves the relay as it was (initially closed).
 *
 *     {"op":"sim.set","id":7,"args":{"id":"B2","state":"open"}}
 *     {"op":"sim.set","id":8,"args":{"id":"R1","psi":180}}
 *         the simulator's hand valves and regulators. Reply:
 *     {"re":7,"ok":true,...} | {"re":7,"ok":false,"error":"..."}
 *
 *   plant -> controller
 *     {"ev":"readings","t":12.34,"readings":{"PT1":14.7,...},"sim":{...}}
 *         every 1/rateHz. `t` is the plant's own seconds since it started.
 *         `sim` is the driver's simControls() block (hand valves and
 *         regulators) and is absent for a model that has none.
 *
 *   When the controller disconnects, the plant opens the ARM relay and drives
 *   every valve to its safe state: de-energized outputs, which is what real
 *   hardware does when the thing steering it dies (the dead-man relay drops).
 *   Instantly here; the real relay takes time (docs/crio/fault-drills.md).
 */
import net from 'node:net';

import { createDriver } from '../hal/index.js';

const DEFAULT_RATE_HZ = 100;

export class PlantServer {
  /**
   * @param {object} options
   * @param {object} options.config     the resolved stand config (valves, sensors, safety, meta)
   * @param {string} [options.simModel] meta.simModel; read from config when omitted
   * @param {number} [options.rateHz]   readings per second
   * @param {string} [options.host]
   * @param {number} [options.port]     0 picks a free port
   * @param {(message: string, level?: string) => void} [options.onEvent]
   * @param {object} [options.driver]   a driver to use instead of building one (tests)
   */
  constructor({ config, simModel, rateHz = DEFAULT_RATE_HZ, host = '127.0.0.1', port = 0, onEvent, driver } = {}) {
    if (!config) throw new Error('PlantServer needs the stand config');
    this.config = config;
    this.model = String(simModel ?? config.meta?.simModel ?? 'draco').toLowerCase();
    this.rateHz = rateHz;
    this.host = host;
    this.port = port;
    this.onEvent = onEvent || (() => {});
    this.driver = driver || createDriver('simulator', { simModel: this.model, onEvent: (m, l) => this.onEvent(m, l) });
    this.server = null;
    this.client = null;
    this.sockets = new Set();   // every open connection, attached or refused, so close() can end them all
    this.timer = null;
    this.startedAt = 0;
    this.valves = new Map(config.valves.map((v) => [v.id, v]));
    this.applied = new Map();   // valve id -> last state applied to the driver
    this.image = new Map();     // valve id -> the state the controller last asked for
    this.arm = true;            // the controller's ARM relay output
  }

  async start() {
    await this.driver.init(this.config);
    this.safeAll();
    this.startedAt = performance.now();
    this.server = net.createServer((sock) => this.accept(sock));
    await new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.port, this.host, resolve);
    });
    this.port = this.server.address().port;
    // The wake is a timer, and a Windows timer fires on a ~15 ms grid; the
    // physics sub-steps by elapsed time, so a late wake costs resolution in
    // the readings, not accuracy in the model.
    this.timer = setInterval(() => this.tick(), 1000 / this.rateHz);
    this.timer.unref?.();
    return this.port;
  }

  async close() {
    clearInterval(this.timer);
    this.timer = null;
    // server.close() waits for every connection to end, so none may be left:
    // a refused one that nobody reads never sees its peer's FIN and would
    // keep close() pending forever.
    for (const sock of this.sockets) sock.destroy();
    await new Promise((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
    await this.driver.close?.();
  }

  /** The valve and sensor tables the controller sets itself up from. */
  describe() {
    const requireArm = this.config.safety?.requireArmToActuate !== false;
    return {
      plant: this.driver.status?.name ?? 'simulator',
      model: this.model,
      rateHz: this.rateHz,
      valves: this.config.valves.map((v) => ({
        id: v.id,
        safeState: v.safeState,
        requiresArm: requireArm && v.requiresArm !== false,
        momentary: Boolean(v.momentary),
        momentaryMs: v.momentaryMs ?? 1000,
        normallyOpen: Boolean(v.normallyOpen),
      })),
      sensors: this.config.sensors.map((s) => s.id),
    };
  }

  accept(sock) {
    this.sockets.add(sock);
    sock.on('close', () => this.sockets.delete(sock));
    sock.on('error', () => {});
    if (this.client) {
      // Refuse, say why, and hang up. The socket is also drained (resume):
      // an unread socket never reports the peer's FIN, so it would not close.
      sock.end(JSON.stringify({ re: null, ok: false, error: 'the plant already has a controller' }) + '\n');
      sock.resume();
      return;
    }
    sock.setNoDelay(true);
    this.client = sock;
    let buf = '';
    sock.setEncoding('utf8');
    sock.on('data', (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (line.trim()) this.handle(sock, line);
      }
    });
    const gone = () => {
      if (this.client !== sock) return;
      this.client = null;
      // Nothing is steering the outputs any more. On the real stand a dead controller stops
      // toggling the dead-man output, the ARM relay drops and every coil loses power, so the
      // relay opens here too: every valve goes to its DE-ENERGIZED position (which is its safe
      // state for every valve the controller accepts a config for), not merely to its safeState.
      this.arm = false;
      this.safeAll();
      this.onEvent('controller disconnected from the plant — ARM relay opened, outputs driven to their safe state', 'warn');
    };
    sock.on('close', gone);
  }

  handle(sock, line) {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    const reply = (obj) => { if (!sock.destroyed) sock.write(JSON.stringify(obj) + '\n'); };

    switch (msg.op) {
      case 'hello':
        reply({ re: msg.id ?? null, ok: true, result: this.describe() });
        // Readings start only now: the controller waits for this reply, and a
        // readings frame ahead of it would be read as a refused hello.
        sock.greeted = true;
        return;

      case 'valves':
        return this.applyValves(msg.args?.valves, msg.args?.arm);

      case 'sim.set': {
        const a = msg.args || {};
        let result;
        if (!this.driver.simControls) result = { ok: false, error: 'this plant has no simulator controls' };
        else if (a.psi !== undefined) result = this.driver.simSetRegulator(String(a.id || ''), a.psi);
        else result = this.driver.simSetManual(String(a.id || ''), a.state);
        return reply({ re: msg.id ?? null, ...result });
      }

      default:
        return reply({ re: msg.id ?? null, ok: false, error: `unknown plant op ${JSON.stringify(msg.op)}` });
    }
  }

  applyValves(image, arm) {
    if (typeof arm === 'boolean') this.arm = arm;
    if (image && typeof image === 'object') {
      for (const [id, state] of Object.entries(image)) {
        if (this.valves.has(id) && (state === 'open' || state === 'closed')) this.image.set(id, state);
      }
    }
    for (const [id, asked] of this.image) {
      const valve = this.valves.get(id);
      // No ARM relay, no power: the coil drops to its de-energized position.
      const state = this.arm ? asked : (valve.normallyOpen ? 'open' : 'closed');
      if (this.applied.get(id) === state) continue;
      this.driver.setValve(valve, state);
      this.applied.set(id, state);
    }
  }

  safeAll() {
    for (const v of this.config.valves) this.applyValves({ [v.id]: v.safeState });
  }

  tick() {
    if (!this.client || this.client.destroyed || !this.client.greeted) {
      // Keep the physics moving with nobody attached, so a controller that
      // reconnects does not find the plant frozen at an old instant.
      try { this.driver.read(); } catch { /* the model has no failure worth logging here */ }
      return;
    }
    let readings;
    try {
      readings = this.driver.read();
    } catch (err) {
      this.onEvent(`plant model failed: ${err.message}`, 'error');
      return;
    }
    const frame = { ev: 'readings', t: Number(((performance.now() - this.startedAt) / 1000).toFixed(3)), readings };
    const sim = this.driver.simControls?.();
    if (sim) frame.sim = sim;
    // A controller that is not reading must not make the plant queue frames:
    // drop this one rather than let the socket buffer grow without bound.
    if (this.client.writableLength > 1_000_000) return;
    this.client.write(JSON.stringify(frame) + '\n');
  }
}
