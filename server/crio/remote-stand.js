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
 *   crashing or appearing to work. Bang-bang, sequences, tare, abort, the GN2
 *   and GOX loops and the COPV press tool are all in that group until the
 *   controller grows them (migration plan phases 2 and 3). Their snapshot
 *   fields are present and inert so the pages draw.
 *
 * Every method that talks to a node is async; index.js awaits them.
 */
import os from 'node:os';
import { EventEmitter } from 'node:events';

import { CrioLink } from './link.js';
import { Recorder } from '../recorder.js';
import { LoopClock } from '../loop-clock.js';
import { RingBuffer, sensorStatus } from '../state.js';

const MAX_EVENTS = 500;
const RATE_WINDOW = 100;       // telemetry arrival times kept per node for the update rate
const SHUTDOWN_TIMEOUT_MS = 1000;

const notAvailable = (what) => ({ ok: false, error: `${what} is not available on the cRIO driver yet` });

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
      try { this.initFromConfig(true); }
      catch (err) { this.log('error', `Config reload: ${err.message}`, 'system'); }
      this.log('info', changed.length ? `Configuration reloaded — ${changed.join(', ')}` : 'Configuration reloaded', 'system');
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
      sim: null,
      refusedReason: null,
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
    node.refusedReason = null;
    node.lastSeq = -1;
    node.rx = [];
    this.log('info', `Node "${node.id}" connected — controller ${hello.controller}, caps: ${[...node.caps].join(', ') || 'none'}`, 'crio');
    // The controller sends a state event right behind the hello; the stand
    // adopts it when it lands. Nothing is pushed from here.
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
    node.abort = f.abort || { active: false, reason: null };
    node.sim = f.sim || null;
    node.invalid = f.invalid || {};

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
    if (reply.state) this.onFrame(node, reply.state, false);
    return reply.ok ? { ...reply, ok: true } : { ok: false, error: reply.error || `${op} refused` };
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

  abort() { return notAvailable('ABORT'); }
  clearAbort() { return notAvailable('ABORT'); }
  tare() { return notAvailable('Tare'); }
  tareTankLevels() { return notAvailable('Tank level tare'); }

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
      confirmed: false, awaiting: null, output: false, cycles: 0, fault: null, lastError: null, lastCommand: null,
    });
    this.bangbang = {
      snapshot: () => Object.fromEntries(this.config.bangbang.map((c) => [c.id, inertController(c)])),
      ownedValves: () => new Map(),
      indicatedValves: () => new Map(),
      isLive: () => false,
      set: () => notAvailable('Bang-bang control'),
      setAll: () => {},
      sync: () => {},
      attach: () => {},
      pushAll: () => {},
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
    this.gn2Press = {
      set: () => notAvailable('The GN2 press loop'),
      snapshot: () => ({ available: false }),
    };
    this.goxPurge = {
      set: () => notAvailable('The GOX purge loop'),
      snapshot: () => ({
        available: false, valve: null, sensor: null, enabled: false, enabledAt: 0, settings: null,
        openedAt: null, closedAt: null, lastOff: null, limits: { maxOpenMs: 0, dwellMs: 0 },
      }),
    };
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
      // Why there is no reading, when the controller says (PROTOCOL 4.1 `invalid`).
      if (!Number.isFinite(v)) {
        const owner = this.sensorOwner.get(s.id);
        const why = owner?.link.ready ? owner.invalid[s.id] : 'disconnected';
        if (why) sensors[s.id].daq = why;
      }
    }

    const valves = {};
    for (const v of this.config.valves) {
      valves[v.id] = { state: this.valveStates[v.id], at: this.valveMeta[v.id]?.at, source: this.valveMeta[v.id]?.source };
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
      controllers: this.bangbang.snapshot(),
      tankLevelTares: {},
      sequence: this.sequencer.snapshot(),
      pressStep: this.pressStep.snapshot(),
      gn2Press: this.gn2Press.snapshot(),
      goxPurge: this.goxPurge.snapshot(),
      recording: this.recorder.snapshot(),
      eventSeq: this.eventSeq,
      configVersion: this.config.meta.configVersion,
      sim,
      // Additive: what each node can do. The pages do not read this yet.
      nodes: this.nodes.map((n) => ({ id: n.id, kind: n.kind, connected: n.link.ready, caps: [...n.caps] })),
    };
  }

  historySnapshot() {
    const out = {};
    for (const [id, ring] of this.history) out[id] = ring.toArrays();
    return out;
  }
}
