/**
 * remote-stand.js — RemoteStandController: the StandController surface, with
 * the authority somewhere else.
 *
 * server/index.js, the spectator server, the Recorder and every browser page
 * are written against StandController. This is a second implementation of that
 * surface for a stand whose valves, interlocks and loops live on one or more
 * controller NODES (docs/crio/ARCHITECTURE.md sections 5.1 and 7). Each method
 * is a request to the owning node; the state it reports comes from the nodes'
 * telemetry, and the screen shows what a node says is true after a command,
 * never a prediction.
 *
 * WRITTEN AGAINST A LIST OF NODES
 *   `nodeSpecs` is an array, one entry for now. One CrioLink per node. Every
 *   valve and sensor has exactly one owning node, resolved in this order:
 *     1. `node` on the valve / sensor in the stand config,
 *     2. a `valves` / `sensors` list on the node spec,
 *     3. the only node, when there is only one.
 *   With several nodes and no owner for something, construction fails: a valve
 *   nobody owns must not be silently routed to whichever node came first.
 *   Commands go to the owner; ARM / DISARM / SAFE ALL go to every node;
 *   telemetry from all nodes is merged into the one snapshot.
 *
 * CAPABILITIES
 *   Each node's hello lists its `caps`. A control is offered only if the node
 *   that would carry it has the capability; otherwise it returns a clear
 *   `{ok:false, error:'... not available on the cRIO driver yet'}` rather than
 *   crashing or appearing to work. Sequences and the COPV press tool are still
 *   in that group until the controller grows them (migration plan phase 3).
 *   Their snapshot fields are present and inert so the pages draw.
 *
 * Every method that talks to a node is async; index.js awaits them.
 */
import os from 'node:os';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';

import { CrioLink } from './link.js';
import { Recorder } from '../recorder.js';
import { LoopClock } from '../loop-clock.js';
import { RingBuffer, sensorStatus, StandController } from '../state.js';
import { GOX_VALVE, GOX_SENSOR, MAX_OPEN_LIMIT_MS, MAX_DWELL_MS } from '../gox-purge.js';

const MAX_EVENTS = 500;
const RATE_WINDOW = 100;       // telemetry arrival times kept per node for the update rate
const SHUTDOWN_TIMEOUT_MS = 1000;
const LOG_CHUNK_BYTES = 64 * 1024;   // one log.fetch; the controller caps it at 256 KiB
const GOX_SETTING_KEYS = ['openAt', 'closeAt', 'maxOpenMs', 'dwellMs'];

const notAvailable = (what) => ({ ok: false, error: `${what} is not available on the cRIO driver yet` });

/**
 * A black-box file name the controller could have made (blackbox.py names them
 * bb_<UTC date>_<time>.csv). Checked here as well as there: the name goes from
 * a URL into a request to another machine, so it must be a bare file name.
 */
export const validLogName = (name) => typeof name === 'string' && /^bb_[A-Za-z0-9_-]{1,64}\.csv$/.test(name);

export class RemoteStandController extends EventEmitter {
  /**
   * @param {object} configStore
   * @param {Array<object>} nodeSpecs   [{ id, kind?, host, port, token?, valves?, sensors?, required?, link? }]
   *                                    `link` supplies a ready-made link (tests)
   * @param {string} baseDir
   * @param {object} [options]
   * @param {number} [options.connectTimeoutMs]  how long start() waits for the nodes
   * @param {string} [options.station]           who commands are attributed to
   * @param {string} [options.driverName]        'crio' | 'crio-sim', for the status and file names
   */
  constructor(configStore, nodeSpecs, baseDir, options = {}) {
    super();
    this.setMaxListeners(0);
    if (!Array.isArray(nodeSpecs) || !nodeSpecs.length) throw new Error('RemoteStandController needs at least one node');
    const ids = nodeSpecs.map((n) => n.id);
    if (new Set(ids).size !== ids.length) throw new Error(`Duplicate node ids: ${ids.join(', ')}`);

    this.configStore = configStore;
    this.baseDir = baseDir;
    this.connectTimeoutMs = options.connectTimeoutMs ?? 5000;
    this.station = options.station ?? os.hostname();
    this.driverName = options.driverName ?? 'crio';

    this.nodes = nodeSpecs.map((spec) => this.makeNode(spec));
    this.nodeById = new Map(this.nodes.map((n) => [n.id, n]));

    this.abortState = { active: false, reason: null, at: 0 };
    this._armed = false;
    this.armedAt = 0;
    this.alertsMuted = { muted: false, at: 0, by: null };

    this.valveStates = {};
    this.valveMeta = {};
    this.readings = {};
    this.history = new Map();
    this.events = [];
    this.eventSeq = 0;
    this.tankLevelTares = {};
    this.lastBroadcast = 0;
    this.tickCount = 0;
    this.valveOwner = new Map();
    this.sensorOwner = new Map();

    this.recorder = new Recorder(this, baseDir);
    this.installUnavailable();
    this.initFromConfig();

    // What the Recorder and the sidecar ask of `stand.driver`.
    const self = this;
    this.driver = {
      name: this.driverName,
      get status() { return self.driverStatus(); },
      // The valve columns of a trace lead with the channel tag (DC2, DC3, ...)
      // when one is known, because that is what every previous trace, the
      // wiring diagram and the plot scripts select by. The simulator fabricates
      // the same labels, so a cRIO trace and a simulator trace read alike.
      dcLabels() {
        const out = {};
        for (const v of self.config.valves) if (Number.isInteger(v.channel)) out[v.id] = `DC${v.channel}`;
        return out;
      },
    };

    configStore.on('reload', (_cfg, changed = []) => {
      try { this.initFromConfig(true); this.pruneTankLevelTares(); }
      catch (err) { this.log('error', `Config reload: ${err.message}`, 'system'); }
      this.log('info', changed.length ? `Configuration reloaded — ${changed.join(', ')}` : 'Configuration reloaded', 'system');
      for (const n of this.nodes) { n.bundleRefused = null; this.syncBundle(n); }
      this.emit('config-reload', this.config, changed);
    });
  }

  get config() { return this.configStore.get(); }
  get armed() { return this._armed; }

  // ---------------------------------------------------------------- nodes ----

  makeNode(spec) {
    const link = spec.link || new CrioLink({ node: spec.id, host: spec.host, port: spec.port, token: spec.token });
    const node = {
      spec, id: spec.id, kind: spec.kind || 'crio', link,
      required: spec.required !== false,
      caps: new Set(),
      frame: null,          // newest telemetry or state frame
      lastSeq: -1,
      rx: [],               // arrival times (ms) of recent telemetry frames
      armed: false,
      abort: { active: false, reason: null },
      invalid: {},
      tare: {},             // sensor id -> offset, for every channel the node can zero
      sim: null,
      refusedReason: null,
      bundleHash: null,     // what the controller says it is running
      bundleWanted: null,   // what this config resolves to for it
      bundleRefused: null,  // a hash it refused, so it is not re-sent in a loop
      syncing: false,
    };
    link.on('ready', (hello) => this.onReady(node, hello));
    link.on('down', (reason, wasReady) => this.onDown(node, reason, wasReady));
    link.on('refused', (reason) => this.onRefused(node, reason));
    link.on('telemetry', (f) => this.onFrame(node, f, true));
    link.on('state', (f) => this.onFrame(node, f, false));
    link.on('log', (ev) => this.onNodeLog(node, ev));
    link.on('event', (ev) => this.log('info', `${node.id}: ${ev.ev} ${JSON.stringify(ev)}`, node.id));
    return node;
  }

  nodesWith(cap) { return this.nodes.filter((n) => n.link.ready && n.caps.has(cap)); }

  /** Decide which node owns each valve and sensor. Throws when it cannot. */
  resolveOwnership() {
    const valveOwner = new Map();
    const sensorOwner = new Map();
    const single = this.nodes.length === 1 ? this.nodes[0] : null;
    const pick = (kind, item, listKey) => {
      let owner = null;
      if (item.node !== undefined) {
        owner = this.nodeById.get(item.node);
        if (!owner) throw new Error(`${kind} ${item.id} names node "${item.node}", which is not configured`);
      } else {
        owner = this.nodes.find((n) => n.spec[listKey]?.includes(item.id)) || single;
        if (!owner) {
          throw new Error(`${kind} ${item.id} has no owning node: set "node" on it, or list it under a node's ${listKey}`);
        }
      }
      return owner;
    };
    for (const v of this.config.valves) valveOwner.set(v.id, pick('valve', v, 'valves'));
    for (const s of this.config.sensors) sensorOwner.set(s.id, pick('sensor', s, 'sensors'));
    return { valveOwner, sensorOwner };
  }

  initFromConfig(isReload = false) {
    const cfg = this.config;
    const { valveOwner, sensorOwner } = this.resolveOwnership();
    this.valveOwner = valveOwner;
    this.sensorOwner = sensorOwner;

    const historyLen = Math.max(60, Math.ceil(cfg.telemetry.historySeconds * cfg.telemetry.streamRateHz));
    for (const v of cfg.valves) {
      if (!(v.id in this.valveStates)) {
        this.valveStates[v.id] = v.safeState;
        this.valveMeta[v.id] = { at: Date.now(), source: 'init' };
      }
    }
    for (const id of Object.keys(this.valveStates)) {
      if (!cfg.valves.some((v) => v.id === id)) { delete this.valveStates[id]; delete this.valveMeta[id]; }
    }
    for (const s of cfg.sensors) if (!this.history.has(s.id)) this.history.set(s.id, new RingBuffer(historyLen));
    for (const id of [...this.history.keys()]) if (!cfg.sensors.some((s) => s.id === id)) this.history.delete(id);

    if (!isReload) {
      this.log('info', `Loaded stand "${cfg.meta.standName}" — ${cfg.valves.length} actuators, ${cfg.sensors.length} sensors, ` +
        `${this.nodes.length} node${this.nodes.length === 1 ? '' : 's'} (${this.nodes.map((n) => n.id).join(', ')})`, 'system');
    }
  }

  // ------------------------------------------------------------ lifecycle ----

  async start() {
    for (const n of this.nodes) n.link.start();
    const ready = Promise.all(this.nodes.map((n) => (n.link.ready
      ? Promise.resolve()
      : new Promise((resolve) => n.link.once('ready', resolve)))));
    let timer;
    const timeout = new Promise((resolve) => { timer = setTimeout(resolve, this.connectTimeoutMs); });
    await Promise.race([ready, timeout]);
    clearTimeout(timer);

    // No safe-all here, unlike a local driver. A controller that is already
    // armed or mid-sequence belongs to the cRIO, and restarting GC during a
    // test must not disturb the stand (ARCHITECTURE 5.3): GC adopts what the
    // controller reports and pushes nothing.
    for (const n of this.nodes) {
      if (!n.link.ready) this.log('warn', `Node "${n.id}" did not answer within ${this.connectTimeoutMs} ms — still trying`, 'system');
    }

    // Tick on the configured sample rate, locked to arriving data the way the
    // local stand's loop is (see loop-clock.js), so the recorder's decimation
    // and the CSV rate mean what they always did.
    this.clock = new LoopClock({ hz: this.config.telemetry.sampleRateHz, onTick: () => this.tick() });
    this.clock.start();
  }

  tick() {
    const now = Date.now();
    this.tickCount++;
    this.recorder.sample(now, this.readings);

    const streamPeriod = 1000 / this.config.telemetry.streamRateHz;
    if (now - this.lastBroadcast >= streamPeriod) {
      this.lastBroadcast = now;
      for (const s of this.config.sensors) {
        const v = this.readings[s.id];
        if (Number.isFinite(v)) this.history.get(s.id)?.push(now, v);
      }
      this.emit('telemetry', this.snapshot());
    }
  }

  async shutdown() {
    if (this.shutDown) return;
    this.shutDown = true;
    this.clock?.stop();
    if (this.recorder.active) this.recorder.stop('server shutdown', 'system');
    // A deliberate quit is a statement of intent, a crash is not: say SAFE ALL
    // and DISARM to every node before closing the links (ARCHITECTURE 6.2).
    try { await this.safeAll('shutdown', SHUTDOWN_TIMEOUT_MS); } catch { /* logged inside */ }
    await Promise.allSettled(this.nodesWith('arm').map((n) =>
      n.link.request('arm', { armed: false }, { src: `shutdown@${this.station}`, timeoutMs: SHUTDOWN_TIMEOUT_MS })));
    for (const n of this.nodes) n.link.close();
  }

  // ---------------------------------------------------------- node events ----

  onReady(node, hello) {
    node.caps = new Set(hello.caps || []);
    node.armed = Boolean(hello.armed);
    node.bundleHash = hello.bundleHash ?? null;
    node.bundleRefused = null;
    node.refusedReason = null;
    node.lastSeq = -1;
    node.rx = [];
    this.log('info', `Node "${node.id}" connected — controller ${hello.controller}, caps: ${[...node.caps].join(', ') || 'none'}`, 'crio');
    // The controller sends a state event right behind the hello; the stand
    // adopts it when it lands. The one thing GC may push is its configuration,
    // and only to a node that is disarmed and not in ABORT (syncBundle).
    this.syncBundle(node);
    this.emit('telemetry', this.snapshot());
  }

  onDown(node, reason, wasReady) {
    if (wasReady) this.log('warn', `Node "${node.id}" link lost: ${reason}`, 'crio');
    // A frozen gauge is the most dangerous kind of wrong: blank this node's
    // sensors rather than leave their last values looking live.
    for (const [id, owner] of this.sensorOwner) if (owner === node) delete this.readings[id];
    node.frame = null;
    node.sim = null;
    node.invalid = {};
    node.tare = {};
    this.emit('telemetry', this.snapshot());
  }

  onRefused(node, reason) {
    if (node.refusedReason !== reason) this.log('error', `Node "${node.id}" refused: ${reason}`, 'crio');
    node.refusedReason = reason;
  }

  onNodeLog(node, ev) {
    this.log(ev.level || 'info', String(ev.message ?? ''), ev.src || node.id);
  }

  /** Apply a telemetry or state frame (or the state in a reply) from one node. */
  onFrame(node, f, isTelemetry) {
    if (isTelemetry) {
      // Frames on one connection arrive in order, so this only guards against
      // a stale frame; a gap in `seq` is drops the controller already counted.
      // lastSeq restarts from -1 at every connect, so a restarted controller
      // is not mistaken for old data.
      if (Number.isFinite(f.seq) && f.seq < node.lastSeq) return;
      node.lastSeq = f.seq;
      node.rx.push(Date.now());
      if (node.rx.length > RATE_WINDOW) node.rx.shift();
    }
    this.applyFrame(node, f);
    if (isTelemetry) this.clock?.poke();
    else this.emit('telemetry', this.snapshot());
  }

  applyFrame(node, f) {
    node.frame = f;
    node.armed = Boolean(f.armed);
    const wasAborted = node.abort.active;
    node.abort = f.abort || { active: false, reason: null };
    if (f.bundleHash !== undefined) node.bundleHash = f.bundleHash;
    // One node aborting aborts the others. This relay goes through GC, so it
    // is a convenience and not a safety layer (ARCHITECTURE 7.1).
    if (!wasAborted && node.abort.active) this.relayAbort(node);
    // A node that was armed when its configuration went stale takes the new
    // one as soon as it is disarmed.
    if (node.bundleWanted && node.bundleHash !== node.bundleWanted && !node.armed && !node.abort.active) this.syncBundle(node);
    node.sim = f.sim || null;
    node.invalid = f.invalid || {};
    node.tare = f.tare || {};

    for (const [id, owner] of this.sensorOwner) {
      if (owner !== node) continue;
      const v = f.readings?.[id];
      if (Number.isFinite(v)) this.readings[id] = v;
      else delete this.readings[id];
    }

    // Valve `at` is the controller's monotonic clock; convert through the
    // frame's own wall time so "open for 2m 14s" is right on GC's clock.
    for (const [id, owner] of this.valveOwner) {
      if (owner !== node) continue;
      const v = f.valves?.[id];
      if (!v) continue;
      this.valveStates[id] = v.state;
      const at = Number.isFinite(v.at) && Number.isFinite(f.t) && Number.isFinite(f.time)
        ? Math.round((f.time - (f.t - v.at)) * 1000)
        : Date.now();
      this.valveMeta[id] = { at, source: v.src };
    }

    const armed = this.nodes.some((n) => n.armed);
    if (armed !== this._armed) { this._armed = armed; this.armedAt = armed ? Date.now() : 0; }
    const aborting = this.nodes.find((n) => n.abort.active);
    if (aborting && !this.abortState.active) {
      this.abortState = { active: true, reason: aborting.abort.reason, at: Date.now() };
    } else if (!aborting && this.abortState.active) {
      this.abortState = { active: false, reason: null, at: 0 };
    }
  }

  /** Send a request; fold a reply's `state` in; turn "no answer" into a result. */
  async ask(node, op, args, source, timeoutMs) {
    let reply;
    try {
      reply = await node.link.request(op, args, { src: `${source}@${this.station}`, ...(timeoutMs ? { timeoutMs } : {}) });
    } catch (err) {
      if (err.code === 'ETIMEDOUT') {
        // The request may or may not have been carried out. Say so, and let
        // the next telemetry frame be the truth.
        return { ok: false, unknown: true, error: `${err.message} — outcome unknown; the next telemetry frame shows the true state` };
      }
      return { ok: false, error: err.message };
    }
    // The state is folded in above and the id is the link's business; what is
    // left is what the operation answered (`tared`, `files`, `hash` ...).
    const { re, state, ...answer } = reply;
    if (state) this.onFrame(node, state, false);
    return reply.ok ? { ...answer, ok: true } : { ok: false, error: reply.error || `${op} refused` };
  }

  // --------------------------------------------------------------- VALVES ----

  async commandValve(id, state, opts = {}) {
    const valve = this.configStore.valve(id);
    if (!valve) return { ok: false, error: `Unknown valve "${id}"` };
    if (state !== 'open' && state !== 'closed') return { ok: false, error: 'state must be "open" or "closed"' };
    const node = this.valveOwner.get(id);
    if (!node) return { ok: false, error: `No node owns ${id}` };
    if (!node.link.ready) return { ok: false, error: `Node "${node.id}" (${valve.name}) is not connected` };
    if (!node.caps.has('valves')) return notAvailable(`Valve control on node "${node.id}"`);
    const res = await this.ask(node, 'valve.set', { valve: id, state }, opts.source || 'operator');
    return res.ok ? { ok: true, state: this.valveStates[id] } : res;
  }

  async toggleValve(id, opts = {}) {
    const current = this.valveStates[id];
    if (current === undefined) return { ok: false, error: `Unknown valve "${id}"` };
    return this.commandValve(id, current === 'open' ? 'closed' : 'open', opts);
  }

  /** SAFE ALL goes to every node, connected or not; an unreachable one is said so. */
  async safeAll(source = 'operator', timeoutMs) {
    const results = await Promise.all(this.nodes.map(async (n) => {
      if (!n.link.ready) return `${n.id}: not connected`;
      if (!n.caps.has('valves')) return null;
      const res = await this.ask(n, 'safe_all', {}, source, timeoutMs);
      return res.ok ? null : `${n.id}: ${res.error}`;
    }));
    const failures = results.filter(Boolean);
    if (failures.length) this.log('error', `SAFE ALL not delivered — ${failures.join('; ')}`, source);
    return failures;
  }

  async setArmed(armed, source = 'operator') {
    armed = Boolean(armed);
    const targets = this.nodesWith('arm');
    if (!targets.length) return notAvailable('ARM');
    if (armed && this.abortState.active) {
      return { ok: false, error: 'Cannot ARM while the stand is in ABORT — clear the abort first' };
    }
    // Every node, or none: one that fails to arm leaves the others disarmed.
    const unreachable = this.nodes.filter((n) => n.caps.has('arm') && !n.link.ready);
    if (armed && unreachable.length) {
      return { ok: false, error: `Cannot ARM: node ${unreachable.map((n) => `"${n.id}"`).join(', ')} is not connected` };
    }
    const results = await Promise.all(targets.map((n) => this.ask(n, 'arm', { armed }, source)));
    const bad = results.find((r) => !r.ok);
    if (bad) {
      if (armed) await Promise.all(targets.map((n) => this.ask(n, 'arm', { armed: false }, source)));
      return { ok: false, error: bad.error };
    }
    this.emit('telemetry', this.snapshot());
    return { ok: true, armed: this.armed };
  }

  /**
   * ABORT goes to every node that can abort, reachable or not; one that
   * cannot be reached is named. Always attempted, never gated.
   */
  async abort(reason = 'Operator abort', source = 'operator') {
    const targets = this.nodes.filter((n) => n.caps.has('abort'));
    if (!targets.length) return notAvailable('ABORT');
    const results = await Promise.all(targets.map(async (n) => {
      if (!n.link.ready) return `${n.id}: not connected`;
      const res = await this.ask(n, 'abort', { reason }, source);
      return res.ok ? null : `${n.id}: ${res.error}`;
    }));
    const failures = results.filter(Boolean);
    if (failures.length) this.log('error', `ABORT not delivered — ${failures.join('; ')}`, source);
    this.emit('telemetry', this.snapshot());
    return failures.length === targets.length
      ? { ok: false, error: `ABORT not delivered — ${failures.join('; ')}` }
      : { ok: true };
  }

  relayAbort(from) {
    for (const n of this.nodes) {
      if (n === from || !n.link.ready || !n.caps.has('abort') || n.abort.active) continue;
      this.ask(n, 'abort', { reason: `node ${from.id}: ${from.abort.reason || 'abort'}` }, 'abort-relay')
        .then((res) => { if (!res.ok) this.log('error', `ABORT relay to "${n.id}" failed: ${res.error}`, 'abort-relay'); });
    }
  }

  async clearAbort(source = 'operator') {
    const targets = this.nodes.filter((n) => n.caps.has('abort'));
    if (!targets.length) return notAvailable('ABORT');
    const active = targets.filter((n) => n.abort.active);
    if (!active.length) return { ok: false, error: 'No active abort' };
    const down = active.filter((n) => !n.link.ready);
    if (down.length) return { ok: false, error: `Cannot clear: node ${down.map((n) => `"${n.id}"`).join(', ')} is not connected` };
    const results = await Promise.all(active.map((n) => this.ask(n, 'abort.clear', {}, source)));
    const bad = results.find((r) => !r.ok);
    this.emit('telemetry', this.snapshot());
    return bad ? { ok: false, error: bad.error } : { ok: true };
  }

  // --------------------------------------------------------------- BUNDLE ----

  /**
   * What one node needs in order to run its part of the stand: its valves and
   * sensors, the regulators on its valves, and the safety policy. Only what
   * the controller acts on is in here, so retiming a sequence or moving an
   * alert bound does not change the hash and does not ask for a disarm.
   */
  bundleFor(node) {
    const cfg = this.config;
    const owns = (id) => this.valveOwner.get(id) === node;
    const pick = (o, keys) => Object.fromEntries(keys.filter((k) => o[k] !== undefined && o[k] !== null).map((k) => [k, o[k]]));
    const REG = ['id', 'name', 'sensor', 'valve', 'isolationValve', 'setpoint', 'deadband', 'setpointMin', 'setpointMax',
      'deadbandMin', 'deadbandMax', 'requiresArm', 'maxOpenMs', 'minIntervalMs', 'maxOpenSeconds', 'abortAbove', 'overpressure'];
    const stand = {
      meta: { standName: cfg.meta?.standName ?? '' },
      valves: cfg.valves.filter((v) => owns(v.id)).map((v) => pick(v,
        ['id', 'name', 'safeState', 'abortState', 'requiresArm', 'momentary', 'momentaryMs', 'normallyOpen'])),
      sensors: cfg.sensors.filter((x) => this.sensorOwner.get(x.id) === node).map((x) => x.id),
      safety: pick(cfg.safety || {}, ['requireArmToActuate', 'autoDisarmAfterSeconds', 'linkLoss']),
      bangbang: (cfg.bangbang || []).filter((c) => owns(c.valve)).map((c) => pick(c, REG)),
    };
    if (cfg.gn2Press && owns(cfg.gn2Press.valve)) stand.gn2Press = pick(cfg.gn2Press, REG);
    // The purge loop runs on the node that owns BOTH its valve and its
    // thermocouple: a loop split across two nodes would regulate on a reading
    // another machine has to forward.
    if (this.valveOwner.get(GOX_VALVE) === node && this.sensorOwner.get(GOX_SENSOR) === node) {
      stand.goxPurge = { valve: GOX_VALVE, sensor: GOX_SENSOR };
    }
    // Coil-current feedback policy applies to every node that measures it.
    if (cfg.feedback) stand.feedback = pick(cfg.feedback, ['thresholdA', 'settleMs', 'trip']);
    const text = JSON.stringify({ stand });
    return { text, hash: crypto.createHash('sha256').update(text, 'utf8').digest('hex') };
  }

  /**
   * Bring a node's configuration in line with this one, if it may be.
   * Never pushed to a node that is ARMED or in ABORT: GC adopts what such a
   * node is running and reports the difference (ARCHITECTURE 5.3).
   */
  async syncBundle(node) {
    if (!node.link.ready || !node.caps.has('bundle') || node.syncing) return;
    let bundle;
    try { bundle = this.bundleFor(node); } catch (err) { this.log('error', `Bundle for "${node.id}": ${err.message}`, 'bundle'); return; }
    const changedTarget = node.bundleWanted !== bundle.hash;
    node.bundleWanted = bundle.hash;
    if (node.bundleHash === bundle.hash || node.bundleRefused === bundle.hash) return;
    if (node.armed || node.abort.active) {
      if (changedTarget) {
        this.log('warn', `Node "${node.id}" is running a different configuration and is ${node.armed ? 'ARMED' : 'in ABORT'} — ` +
          'not pushing. It takes the new one when it is disarmed.', 'bundle');
      }
      return;
    }
    node.syncing = true;
    try {
      const res = await this.ask(node, 'bundle.activate', bundle, 'gc', 5000);
      if (res.ok) {
        node.bundleHash = res.hash ?? bundle.hash;
      } else {
        node.bundleRefused = bundle.hash;
        this.log('error', `Node "${node.id}" refused the configuration: ${res.error}`, 'bundle');
      }
    } finally {
      node.syncing = false;
    }
    this.emit('telemetry', this.snapshot());
  }

  /** 'in-sync' | 'differs' | null (the node does not take bundles, or is down). */
  syncState(node) {
    if (!node.link.ready || !node.caps.has('bundle') || !node.bundleWanted) return null;
    return node.bundleHash === node.bundleWanted ? 'in-sync' : 'differs';
  }

  // ----------------------------------------------------------------- TARE ----

  /** Offsets of every channel a connected node can zero, by sensor id. */
  tareStatus() {
    const out = {};
    for (const [id, owner] of this.sensorOwner) {
      if (owner.link.ready && Number.isFinite(owner.tare[id])) out[id] = owner.tare[id];
    }
    return out;
  }

  /**
   * Zero sensors, or clear a zero. The legacy contract (state.js tare):
   *   { sensors: ['PT1'] } | { kind: 'pressure' }  [, clear: true ]
   * GC resolves `kind` to ids and groups them by owning node; the controller
   * does the zeroing and the refusals (a sensor a live regulator steers on),
   * and writes the log line, so the stand log reads the same whichever side
   * did it. The reply's `unsupported` is the controller's `skipped`: channels
   * it had no reading to zero against.
   */
  async tare(spec = {}, source = 'operator') {
    const clear = Boolean(spec.clear);
    let ids;
    if (Array.isArray(spec.sensors) && spec.sensors.length) {
      ids = spec.sensors;
    } else if (spec.kind) {
      const tareable = this.tareStatus();
      ids = this.config.sensors.filter((s) => s.kind === spec.kind && s.id in tareable).map((s) => s.id);
      if (!ids.length) return { ok: false, error: `No tareable ${spec.kind} sensors` };
    } else {
      return { ok: false, error: 'Specify sensors[] or kind to tare' };
    }

    const unknown = ids.filter((id) => !this.configStore.sensor(id));
    if (unknown.length) return { ok: false, error: `Unknown sensor(s): ${unknown.join(', ')}` };

    const groups = new Map();
    for (const id of ids) {
      const node = this.sensorOwner.get(id);
      if (!groups.has(node)) groups.set(node, []);
      groups.get(node).push(id);
    }
    // Every node is checked before any is asked, so a refusal that can be
    // foreseen does not leave some of the channels zeroed and some not.
    for (const node of groups.keys()) {
      if (!node.link.ready) return { ok: false, error: `Node "${node.id}" is not connected` };
      if (!node.caps.has('tare')) return notAvailable(`Tare on node "${node.id}"`);
    }
    const asked = [...groups];
    const results = await Promise.all(asked.map(([node, list]) =>
      this.ask(node, 'tare', { sensors: list, ...(clear ? { clear: true } : {}) }, source)));

    const tared = results.flatMap((r) => (r.ok ? r.tared || [] : []));
    const skipped = results.flatMap((r) => (r.ok ? r.skipped || [] : []));
    const failed = results.map((r, i) => (r.ok ? null : `${asked[i][0].id}: ${r.error}`)).filter(Boolean);
    if (failed.length) {
      return {
        ok: false,
        error: failed.join('; ') + (tared.length ? ` (already zeroed: ${tared.join(', ')})` : ''),
        ...(tared.length ? { tared } : {}),
      };
    }
    this.emit('telemetry', this.snapshot());
    return { ok: true, tared, skipped, unsupported: skipped };
  }

  // Pure arithmetic over the readings and the P&ID's level blocks, with the
  // tare kept on `this.tankLevelTares`: the same functions, not a copy, so the
  // two stands cannot disagree about what a tank level tare means.
  // (They read this.config, this.readings, this.bangbang.snapshot() and
  // this.sequencer.running, all of which this class has.)
  static {
    for (const name of ['levelTanks', 'tankLevelDelta', 'tareTankLevels', 'pruneTankLevelTares']) {
      Object.defineProperty(RemoteStandController.prototype, name,
        Object.getOwnPropertyDescriptor(StandController.prototype, name));
    }
  }

  setAlertsMuted(muted, source = 'operator') {
    muted = Boolean(muted);
    if (muted === this.alertsMuted.muted) return { ok: true, muted };
    this.alertsMuted = { muted, at: Date.now(), by: source };
    this.log(muted ? 'warn' : 'info', muted ? 'PT ALERTS MUTED' : 'PT alerts unmuted', source);
    this.emit('telemetry', this.snapshot());
    return { ok: true, muted };
  }

  /** Simulator hand valves and regulators, from whichever node's plant offers them. */
  async simCommand(spec = {}, source = 'operator') {
    const node = this.nodesWith('sim')[0];
    if (!node) return { ok: false, error: `The ${this.driverName} driver has no simulator controls` };
    // { id: 'SV-LOXBB', amps: 0 } forces that valve's measured coil current, and
    // { id, amps: null } lets it go: how a feedback fault is drilled without
    // touching a wire (sim.feedback; the plant backend only).
    if (spec.amps !== undefined) {
      const res = await this.ask(node, 'sim.feedback', { valve: spec.id, amps: spec.amps }, source);
      if (res.ok) {
        this.log('command', spec.amps === null ? `SIM ${spec.id} coil current released` : `SIM ${spec.id} coil current forced to ${spec.amps} A`, source);
      }
      return res;
    }
    const args = { ...spec };
    if (spec.toggle) {
      const current = node.sim?.manual?.[spec.id]?.state;
      if (!current) return { ok: false, error: `No hand valve "${spec.id}" in the simulator` };
      args.state = current === 'open' ? 'closed' : 'open';
      delete args.toggle;
    }
    const res = await this.ask(node, 'sim.set', args, source);
    if (res.ok) {
      if (spec.psi !== undefined) this.log('command', `SIM ${args.id} (${res.name}) set to ${res.psi} psi`, source);
      else this.log('command', `SIM ${args.id} (${res.name}) -> ${String(res.state).toUpperCase()}`, source);
    }
    return res;
  }

  // ------------------------------------------- features for later phases ----

  installUnavailable() {
    const inertController = (c) => ({
      side: c.side, enabled: false, liveSince: null,
      setpoint: c.setpoint, deadband: c.deadband,
      maxOpenMs: c.maxOpenMs ?? 0, minIntervalMs: c.minIntervalMs ?? 0, maxOpenSeconds: c.maxOpenSeconds ?? 0,
      ventTrigger: c.ventTrigger ?? null, ventAuto: c.ventAuto ?? false, predictive: c.predictive ?? false,
      abortAbove: c.abortAbove ?? null, ptOffset: null, board: null,
      pandaFeatures: false,
      confirmed: false, awaiting: null, output: false, cycles: 0, fault: null, lastError: null, lastCommand: null,
    });
    // A regulator ("block") lives on the node that owns its valve.
    const blockNode = (valveId) => this.valveOwner.get(valveId) ?? null;
    const blockFrame = (id, valveId) => {
      const n = blockNode(valveId);
      return n?.link.ready ? n.frame?.blocks?.[id] ?? null : null;
    };
    // The controller's clock is monotonic; put a block's times on GC's clock.
    const toMs = (node, t) => {
      const f = node?.frame;
      return Number.isFinite(t) && f && Number.isFinite(f.t) && Number.isFinite(f.time)
        ? Math.round((f.time - (f.t - t)) * 1000) : null;
    };
    const setBlock = async (id, valveId, patch, source, what) => {
      const node = blockNode(valveId);
      if (!node) return { ok: false, error: `No node owns ${valveId}` };
      if (!node.link.ready) return { ok: false, error: `Node "${node.id}" is not connected` };
      if (!node.caps.has('blocks')) return notAvailable(what);
      return this.ask(node, 'block.set', { id, ...patch }, source);
    };

    // The bang-bang cards were written for a regulator on the PANDA, reported
    // through a `board` heartbeat. The regulator is now a block on the
    // controller, reading the same transducer the screen does, so `board` is
    // filled in from the block: there is no echo to wait for and nothing stale
    // while the link is up. Auto-vent, predictive shutoff and the board-side
    // tare were PANDA features and are not offered.
    const TANK_KEYS = ['enabled', 'setpoint', 'deadband', 'maxOpenMs', 'minIntervalMs', 'maxOpenSeconds'];
    const controller = (c) => {
      const node = blockNode(c.valve);
      const b = blockFrame(c.id, c.valve);
      if (!b) return inertController(c);
      const open = this.valveStates[c.valve] === 'open';
      return {
        side: c.side, enabled: b.enabled, liveSince: b.enabled ? toMs(node, b.enabledAt) : null,
        setpoint: b.setpoint, deadband: b.deadband,
        maxOpenMs: b.maxOpenMs, minIntervalMs: b.minIntervalMs, maxOpenSeconds: b.maxOpenSeconds,
        ventTrigger: c.ventTrigger ?? null, ventAuto: false, predictive: false,
        abortAbove: b.abortAbove ?? null, ptOffset: null,
        // Tells the card not to draw the controls that belong to the PANDA.
        pandaFeatures: false,
        board: {
          state: b.enabled ? 'SUS' : 'OFF', stateValid: true, press: b.enabled && open, vent: false,
          pressure: Number.isFinite(b.value) ? b.value : null, stale: false, lastBeatAt: Date.now(),
          echoes: true, confirmed: { setpoint: b.setpoint, deadband: b.deadband },
        },
        confirmed: true, awaiting: null, output: b.enabled && open, cycles: b.cycles ?? 0,
        fault: b.fault ?? null, lastError: null, lastCommand: null, phase: b.phase,
      };
    };
    const liveControllers = () => this.config.bangbang.filter((c) => blockFrame(c.id, c.valve)?.enabled);
    this.bangbang = {
      snapshot: () => Object.fromEntries(this.config.bangbang.map((c) => [c.id, controller(c)])),
      ownedValves: () => new Map(liveControllers().map((c) => [c.valve, c])),
      indicatedValves: () => {
        const out = new Map();
        for (const c of liveControllers()) for (const id of c.indicateValves || []) if (id !== c.valve) out.set(id, c);
        return out;
      },
      isLive: (id) => liveControllers().some((c) => c.id === id),
      set: async (id, body = {}, source = 'operator') => {
        const c = this.config.bangbang.find((x) => x.id === id);
        if (!c) return { ok: false, error: `Unknown controller "${id}"` };
        if (body.abortAbove !== undefined) return { ok: false, error: 'abortAbove is set in the stand config, not from the control screen' };
        if (body.vent || body.abort || body.ventAuto === true || body.predictive === true) {
          return notAvailable('Vent, side-abort, auto-vent and predictive shutoff (PANDA features)');
        }
        const patch = Object.fromEntries(TANK_KEYS.filter((k) => body[k] !== undefined).map((k) => [k, body[k]]));
        if (!Object.keys(patch).length) return { ok: true };
        return setBlock(id, c.valve, patch, source, 'Bang-bang control');
      },
      setAll: async (patch, source = 'operator') => {
        const results = await Promise.all(this.config.bangbang.map((c) => this.bangbang.set(c.id, patch, source)));
        return results.find((r) => !r.ok) ?? { ok: true };
      },
      sync: () => {},
      attach: () => {},
      pushAll: () => {},
    };
    const GN2_KEYS = ['enabled', 'sensor', 'setpoint', 'deadband', 'maxOpenMs', 'minIntervalMs', 'overpressure'];
    this.gn2Press = {
      set: async (body = {}, source = 'operator') => {
        const cfg = this.config.gn2Press;
        if (!cfg) return { ok: false, error: 'This stand has no GN2 press controller' };
        const patch = Object.fromEntries(GN2_KEYS.filter((k) => body[k] !== undefined).map((k) => [k, body[k]]));
        return setBlock('gn2Press', cfg.valve, patch, source, 'The GN2 press loop');
      },
      snapshot: () => {
        const cfg = this.config.gn2Press;
        if (!cfg) return { available: false };
        const node = blockNode(cfg.valve);
        const b = blockFrame('gn2Press', cfg.valve);
        if (!b) return { available: false };
        return {
          available: true, name: cfg.name, valve: cfg.valve, isolationValve: cfg.isolationValve ?? null,
          requiresArm: cfg.requiresArm !== false, enabled: b.enabled, enabledAt: b.enabled ? toMs(node, b.enabledAt) : null,
          sensor: b.sensor, setpoint: b.setpoint, deadband: b.deadband, maxOpenMs: b.maxOpenMs,
          minIntervalMs: b.minIntervalMs, overpressure: b.overpressure,
          open: this.valveStates[cfg.valve] === 'open', openedAt: toMs(node, b.openedAt),
          dwellLeftMs: b.dwellLeftMs ?? 0, cycles: b.cycles ?? 0, fault: b.fault ?? null,
          trip: b.trip ? { ...b.trip, at: toMs(node, b.trip.at) } : null,
          limits: {
            setpointMin: cfg.setpointMin ?? 0, setpointMax: cfg.setpointMax ?? null, setpointStep: cfg.setpointStep ?? 1,
            deadbandMin: cfg.deadbandMin ?? 0, deadbandMax: cfg.deadbandMax ?? null, maxOpenMs: 60000, minIntervalMs: 60000,
          },
        };
      },
    };
    this.sequencer = {
      running: false,
      active: null,
      ownsValve: () => false,
      start: () => notAvailable('Sequences'),
      stop: () => notAvailable('Sequences'),
      sendToPanda: async () => notAvailable('Sequences'),
      snapshot: () => ({ running: false, id: null, name: null, t: 0, duration: 0, step: 0, steps: 0 }),
    };
    this.pressStep = {
      start: () => notAvailable('The COPV press step'),
      stop: () => notAvailable('The COPV press step'),
      vent: () => notAvailable('The COPV press step'),
      snapshot: () => ({ available: false, valve: null, isolation: null, sensor: null, vent: null, maxStepMs: 0, active: null, last: null }),
    };
    // The GOX purge loop is the `goxPurge` block, with the legacy card's body
    // and snapshot shape on this side (public/js/gox-purge.js is unchanged).
    this.goxPurge = {
      set: async (body = {}, source = 'operator') => {
        if (!blockFrame('goxPurge', GOX_VALVE)) {
          return { ok: false, error: `This stand has no ${GOX_VALVE} (PB6) and ${GOX_SENSOR} (Dragon) on a controller that can run the purge loop` };
        }
        const patch = {};
        if (body.enable !== undefined) patch.enabled = Boolean(body.enable);
        // Numbers, as the legacy loop coerces them; one that is not a number
        // reaches the controller as null and is refused there by name.
        for (const k of GOX_SETTING_KEYS) if (body[k] !== undefined) patch[k] = Number(body[k]);
        if (!Object.keys(patch).length) return { ok: true };
        return setBlock('goxPurge', GOX_VALVE, patch, source, 'The GOX purge loop');
      },
      snapshot: () => {
        const limits = { maxOpenMs: MAX_OPEN_LIMIT_MS, dwellMs: MAX_DWELL_MS };
        const b = blockFrame('goxPurge', GOX_VALVE);
        if (!b) {
          return {
            available: false, valve: null, sensor: null, enabled: false, enabledAt: 0, settings: null,
            openedAt: null, closedAt: null, lastOff: null, limits,
          };
        }
        const node = blockNode(GOX_VALVE);
        return {
          available: true,
          valve: GOX_VALVE,
          sensor: GOX_SENSOR,
          enabled: b.enabled,
          enabledAt: b.enabled ? toMs(node, b.enabledAt) ?? 0 : 0,
          settings: b.settings ? { ...b.settings } : null,
          openedAt: toMs(node, b.openedAt),
          closedAt: b.enabled ? toMs(node, b.closedAt) : null,
          lastOff: b.lastOff ? { reason: b.lastOff.reason, at: toMs(node, b.lastOff.at), source: b.lastOff.src } : null,
          limits,
        };
      },
    };
  }

  // ------------------------------------------------------------- BLACK BOX ----

  /**
   * The black-box files on every node that keeps them (PROTOCOL 3.1 `log.list`):
   * { nodes: [{ node, files: [{ name, bytes, mtime, open }], error? }] }.
   * A node that does not have the capability is left out; one that is down is
   * listed with the reason, so a missing file is not mistaken for no file.
   */
  async listLogs() {
    const nodes = [];
    for (const node of this.nodes) {
      if (!node.caps.has('blackbox')) continue;
      if (!node.link.ready) { nodes.push({ node: node.id, files: [], error: 'not connected' }); continue; }
      const res = await this.ask(node, 'log.list', {}, 'logs');
      nodes.push(res.ok ? { node: node.id, files: res.files || [] } : { node: node.id, files: [], error: res.error });
    }
    return { nodes };
  }

  /**
   * One black-box file as a sequence of Buffers, read from the controller a
   * chunk at a time (`log.fetch`). The first chunk is fetched before anything
   * is yielded, so a caller can turn "no such file" into a 404 before it has
   * sent a header. Throws an Error with `status` (404, 502 or 503).
   */
  async *streamLog(nodeId, name) {
    const fail = (status, message) => Object.assign(new Error(message), { status });
    const node = this.nodeById.get(nodeId);
    if (!node || !node.caps.has('blackbox')) throw fail(404, `No black box on node "${nodeId}"`);
    if (!validLogName(name)) throw fail(404, 'Not a black-box file name');
    let offset = 0;
    for (;;) {
      if (!node.link.ready) throw fail(503, `Node "${node.id}" is not connected`);
      const res = await this.ask(node, 'log.fetch', { name, offset, length: LOG_CHUNK_BYTES }, 'download');
      if (!res.ok) throw fail(/no such|not found|cannot find/i.test(res.error) ? 404 : 502, res.error);
      // latin-1 on the wire, so a chunk boundary can never split a character.
      const chunk = Buffer.from(String(res.data ?? ''), 'latin1');
      if (!chunk.length && !res.eof) throw fail(502, `Node "${node.id}" returned an empty chunk at ${offset}`);
      if (chunk.length) yield chunk;
      offset += chunk.length;
      if (res.eof) return;
    }
  }

  // --------------------------------------------------------------- EVENTS ----

  log(level, message, source = 'system') {
    const entry = { seq: ++this.eventSeq, t: Date.now(), level, message, source };
    this.events.push(entry);
    if (this.events.length > MAX_EVENTS) this.events.splice(0, this.events.length - MAX_EVENTS);
    this.recorder.noteEvent(`[${level}] ${message}`);
    this.emit('event', entry);
    const stamp = new Date(entry.t).toISOString().slice(11, 23);
    console.log(`${stamp} [${level.padEnd(8)}] ${message}${source ? `  (${source})` : ''}`);
    return entry;
  }

  // ------------------------------------------------------------ SNAPSHOT ----

  /** Measured telemetry rate of one node, or null when it is not arriving. */
  rxHz(node) {
    const a = node.rx;
    if (a.length < 2 || Date.now() - a[a.length - 1] > 2000) return null;
    const span = (a[a.length - 1] - a[0]) / 1000;
    return span > 0 ? (a.length - 1) / span : null;
  }

  /** One entry per node in the header's `devices` list; chrome.js draws a chip for each. */
  deviceStatus(node) {
    const f = node.frame;
    const one = this.nodes.length === 1;
    const caps = [...node.caps];
    return {
      key: one ? 'crio' : `crio:${node.id}`,
      name: 'crio',
      node: node.id,
      kind: node.kind,
      connected: node.link.ready,
      required: node.required,
      failed: false,
      lastRxAt: node.link.lastRxAt || 0,
      waitingSince: node.link.waitingSince,
      rxUpdateHz: node.link.ready ? this.rxHz(node) : null,
      rxFrameHz: null,
      rxCards: null,
      lostReason: node.refusedReason || node.link.lostReason,
      sampleClockHz: null,
      detail: node.link.ready
        ? `${node.id} @ ${node.spec.host}:${node.spec.port} — controller ${node.link.hello.controller}, caps: ${caps.join(', ')}`
        : `${node.id} @ ${node.spec.host}:${node.spec.port}`,
      // The scan's own timing, from the controller's telemetry (PROTOCOL 4.1).
      scan: node.link.ready && f?.scan ? f.scan : null,
      caps,
      // Whether the controller is running the configuration on this screen.
      sync: this.syncState(node),
      droppedFrames: f?.link?.droppedFrames ?? null,
    };
  }

  driverStatus() {
    const devices = this.nodes.map((n) => this.deviceStatus(n));
    const rx = devices.map((d) => d.lastRxAt).filter(Boolean);
    return {
      name: this.driverName,
      connected: devices.every((d) => d.connected || !d.required),
      lastRxAt: rx.length ? Math.max(...rx) : 0,
      detail: `${this.nodes.length} node${this.nodes.length === 1 ? '' : 's'}: ${devices.map((d) => `${d.node} ${d.connected ? 'up' : 'down'}`).join(', ')}`,
      devices,
    };
  }

  snapshot() {
    const sensors = {};
    for (const s of this.config.sensors) {
      const v = this.readings[s.id];
      sensors[s.id] = {
        v: Number.isFinite(v) ? Number(v.toFixed(4)) : null,
        status: sensorStatus(s, v),
      };
      // A `tare` field means the node can zero this channel, and its value is
      // what is being subtracted: the same meaning as on the legacy stand.
      const offset = this.sensorOwner.get(s.id)?.link.ready ? this.sensorOwner.get(s.id).tare[s.id] : undefined;
      if (Number.isFinite(offset)) sensors[s.id].tare = Number(offset.toFixed(4));
      // Why there is no reading, when the controller says (PROTOCOL 4.1 `invalid`).
      if (!Number.isFinite(v)) {
        const owner = this.sensorOwner.get(s.id);
        const why = owner?.link.ready ? owner.invalid[s.id] : 'disconnected';
        if (why) sensors[s.id].daq = why;
      }
    }

    // A valve a live regulator owns is drawn as "under bang-bang", as before.
    const controllers = this.bangbang.snapshot();
    const owned = this.bangbang.ownedValves();
    const indicated = this.bangbang.indicatedValves();
    const valves = {};
    const dcLabels = this.driver.dcLabels();
    for (const v of this.config.valves) {
      valves[v.id] = { state: this.valveStates[v.id], at: this.valveMeta[v.id]?.at, source: this.valveMeta[v.id]?.source };
      // Coil current, where the node measures it, in the shape the pages
      // already read for a PANDA channel. `fault` is the controller's own
      // finding (commanded and measured disagreed past the settling time).
      const owningNode = this.valveOwner.get(v.id);
      const fb = owningNode?.link.ready ? owningNode.frame?.valves?.[v.id] : null;
      if (fb && Number.isFinite(fb.amps)) {
        valves[v.id].dc = { id: dcLabels[v.id] ?? v.id, amps: fb.amps, energized: Boolean(fb.energized) };
        if (fb.fault) valves[v.id].dc.fault = fb.fault;
      }
      const owner = owned.get(v.id);
      if (owner) {
        valves[v.id].bb = owner.id;
        valves[v.id].bbSince = controllers[owner.id]?.liveSince ?? null;
      } else if (indicated.has(v.id)) {
        valves[v.id].bbSide = indicated.get(v.id).id;
      }
    }

    const sim = this.nodesWith('sim').map((n) => n.sim).find(Boolean) ?? null;
    return {
      t: Date.now(),
      armed: this.armed,
      armedAt: this.armedAt,
      abort: this.abortState,
      alerts: { ...this.alertsMuted },
      driver: this.driverStatus(),
      valves,
      sensors,
      controllers,
      tankLevelTares: { ...this.tankLevelTares },
      sequence: this.sequencer.snapshot(),
      pressStep: this.pressStep.snapshot(),
      gn2Press: this.gn2Press.snapshot(),
      goxPurge: this.goxPurge.snapshot(),
      recording: this.recorder.snapshot(),
      eventSeq: this.eventSeq,
      configVersion: this.config.meta.configVersion,
      sim,
      // Additive: what each node can do. The pages do not read this yet.
      nodes: this.nodes.map((n) => ({ id: n.id, kind: n.kind, connected: n.link.ready, caps: [...n.caps], sync: this.syncState(n) })),
    };
  }

  historySnapshot() {
    const out = {};
    for (const [id, ring] of this.history) out[id] = ring.toArrays();
    return out;
  }
}
