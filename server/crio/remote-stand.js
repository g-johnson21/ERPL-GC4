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
 *   crashing or appearing to work. Sequences, hold points, scripts and the COPV
 *   press tool need the `sequences` / `scripts` caps (the controller grew them
 *   in migration plan phase 3); a node without them leaves those controls
 *   refusing and their snapshot fields inert, so the pages still draw.
 *
 * SCRIPTS (docs/crio/SCRIPTING.md section 8)
 *   An optional ProgramStore holds the StandScript files. They go to the
 *   controller inside the bundle, next to `stand`, and the same rules decide
 *   when: never pushed to a node that is in ABORT or running a sequence, and
 *   while ARMED only as an attempt the controller may refuse (it accepts a
 *   change to sequences alone). A refusal or a deferral is never reported as
 *   applied: `sync` on the node's device entry says `differs` and why.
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
import { buildStub } from './program-store.js';

const MAX_EVENTS = 500;
const RATE_WINDOW = 100;       // telemetry arrival times kept per node for the update rate
const SHUTDOWN_TIMEOUT_MS = 1000;
const LOG_CHUNK_BYTES = 64 * 1024;   // one log.fetch; the controller caps it at 256 KiB
const GOX_SETTING_KEYS = ['openAt', 'closeAt', 'maxOpenMs', 'dwellMs'];

/**
 * The script sequence the COPV Press Tool drives on the cRIO drivers. The tool
 * is a script with hold points (MIGRATION_PLAN 3.8); this is the id, a function
 * name, that the panel and the `pressStep` adapter look for. A stand without it
 * has no tool, as a stand without a GN2 loop never had.
 */
export const COPV_SEQUENCE = 'copv_press';
const VENT_VALVE = 'GN2-VENT';   // the vehicle's bus vent, as in press-step.js

const notAvailable = (what) => ({ ok: false, error: `${what} is not available on the cRIO driver yet` });

/** A refusal that is about WHEN, not WHAT: the same bundle is fine once the stand is disarmed or idle. */
const isDeferral = (error) => /ARMED|disarm|sequence is running|ABORT/i.test(String(error ?? ''));

const sameJson = (a, b) => JSON.stringify(a) === JSON.stringify(b);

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
   * @param {import('./program-store.js').ProgramStore} [options.programStore]  the StandScript files
   * @param {(files: object, stand: object) => Promise<object>} [options.localChecker]
   *        the laptop-side checker, used when no controller is connected (default: the Python CLI)
   * @param {string} [options.root]              repo root, for the default local checker
   * @param {() => object|null} [options.wiring] the `crio` wiring (comments already dropped) to put in every
   *        bundle, or null for none. Only --driver=crio has one; crio-sim sends no wiring.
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
    this.program = options.programStore ?? null;
    this.root = options.root ?? baseDir;
    this.localChecker = options.localChecker ?? null;
    this.wiringSource = options.wiring ?? null;
    /** The newest check of the files on disk: { at, via, valid, diagnostics, summary, error, hash } or null. */
    this.lastCheck = null;
    this.checkSeq = 0;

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
      for (const n of this.nodes) { this.forgetOutcome(n); this.syncBundle(n); }
      this.emit('config-reload', this.config, changed);
      this.recheck();
    });

    // A script edited on the Scripts tab, or in any editor, is a config change:
    // checked, then synced on the same rules (never into ABORT or a running sequence).
    this.program?.on('change', (names, how) => this.onScriptsChanged(names, how));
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
      refusal: null,        // why: { hash, error, diagnostics, at } (kept for the Scripts tab)
      deferred: null,       // { hash, reason }: wanted, not refused, waiting for disarm / idle
      armedAttempt: null,   // the hash already offered while armed, so it is not offered every frame
      syncing: false,
      seqList: [],          // seq.list: every sequence the active bundle defines
    };
    link.on('ready', (hello) => this.onReady(node, hello));
    link.on('down', (reason, wasReady) => this.onDown(node, reason, wasReady));
    link.on('refused', (reason) => this.onRefused(node, reason));
    link.on('telemetry', (f) => this.onFrame(node, f, true));
    link.on('state', (f) => this.onFrame(node, f, false));
    link.on('log', (ev) => this.onNodeLog(node, ev));
    link.on('event', (ev) => this.onNodeEvent(node, ev));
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
    // Watch the scripts folder from the start: an edit made while the
    // controller is still connecting is picked up like any other.
    this.program?.start();
    this.writeStub();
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
    this.program?.close();
    if (this.recorder.active) this.recorder.stop('server shutdown', 'system');
    // A deliberate quit is a statement of intent, a crash is not: say SAFE ALL
    // and DISARM to every node before closing the links (ARCHITECTURE 6.2).
    const seq0 = this.eventSeq;
    const wasArmed = this.nodes.some((n) => n.armed && n.link.ready);
    try { await this.safeAll('shutdown', SHUTDOWN_TIMEOUT_MS); } catch { /* logged inside */ }
    await Promise.allSettled(this.nodesWith('arm').map((n) =>
      n.link.request('arm', { armed: false }, { src: `shutdown@${this.station}`, timeoutMs: SHUTDOWN_TIMEOUT_MS })));
    // The controller logs "STAND DISARMED" a scan after it acknowledges the request; give that line (the
    // record of who disarmed and why) a moment to arrive before the link is closed on it.
    if (wasArmed) {
      const end = Date.now() + 300;
      while (Date.now() < end && !this.events.some((e) => e.seq > seq0 && /STAND DISARMED/.test(e.message))) {
        await new Promise((r) => setTimeout(r, 10));
      }
    }
    for (const n of this.nodes) n.link.close();
  }

  // ---------------------------------------------------------- node events ----

  onReady(node, hello) {
    node.caps = new Set(hello.caps || []);
    node.armed = Boolean(hello.armed);
    node.bundleHash = hello.bundleHash ?? null;
    node.refusedReason = null;
    this.forgetOutcome(node);
    node.lastSeq = -1;
    node.rx = [];
    this.log('info', `Node "${node.id}" connected — controller ${hello.controller}, caps: ${[...node.caps].join(', ') || 'none'}`, 'crio');
    // The controller sends a state event right behind the hello; the stand
    // adopts it when it lands. The one thing GC may push is its configuration,
    // and only to a node that is disarmed and not in ABORT (syncBundle).
    this.syncBundle(node).finally(() => this.refreshSequences(node));
    this.emit('telemetry', this.snapshot());
  }

  onDown(node, reason, wasReady) {
    if (wasReady) this.log('warn', `Node "${node.id}" link lost: ${reason}`, 'crio');
    // A frozen gauge is the most dangerous kind of wrong: blank this node's
    // sensors rather than leave their last values looking live.
    for (const [id, owner] of this.sensorOwner) if (owner === node) delete this.readings[id];
    node.frame = null;
    node.seqList = [];
    node.sim = null;
    node.invalid = {};
    node.tare = {};
    // A node that is not heard from is not known to be armed: its relay may well have dropped (a dead
    // controller drops the dead-man), and GC must not keep saying ARMED on the strength of its last
    // frame. Its valves are drawn as unknown in the snapshot (`unknown: true`) for the same reason.
    // An ABORT it had latched stays shown: clearing it needs the node back (clearAbort).
    node.armed = false;
    const armed = this.nodes.some((n) => n.armed);
    if (armed !== this._armed) { this._armed = armed; this.armedAt = armed ? Date.now() : 0; }
    this.emit('telemetry', this.snapshot());
  }

  onRefused(node, reason) {
    if (node.refusedReason !== reason) this.log('error', `Node "${node.id}" refused: ${reason}`, 'crio');
    node.refusedReason = reason;
  }

  /**
   * Events other than telemetry, state and log. A sequence start or end, a hold
   * and a fault each already have a log line written by the controller (which
   * is what reaches the event log and the CSV), and the same facts are in
   * telemetry, so they are not logged a second time here; they are passed on
   * for anyone who wants the edge rather than the level.
   */
  onNodeEvent(node, ev) {
    if (ev.ev === 'sequence' || ev.ev === 'hold' || ev.ev === 'fault') {
      this.emit('node-event', node.id, ev);
      // A sequence that ended is when a deferred bundle may go in.
      if (ev.ev === 'sequence' && ev.status !== 'start') this.retryDeferred(node);
      return;
    }
    if (ev.ev === 'bundle') return;   // our own activation, said by the reply
    this.log('info', `${node.id}: ${ev.ev} ${JSON.stringify(ev)}`, node.id);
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
    if (node.bundleWanted && node.bundleHash !== node.bundleWanted && !node.armed && !node.abort.active && !this.nodeSequence(node)) {
      this.syncBundle(node);
    }
    // A change deferred because a sequence was running (or the node was in ABORT) is retried by the first
    // frame that shows the node idle. The `sequence` end EVENT cannot do it alone: it arrives before the frame
    // that clears `frame.sequence`, so a retry made from it still sees the sequence and defers again, and
    // while the stand stays armed nothing else would ever retry (disarm is the other trigger, above).
    if (node.deferred && /sequence is running|in ABORT/.test(node.deferred.reason) && !node.abort.active && !this.nodeSequence(node)) {
      this.syncBundle(node);
    }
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
    // A bundle refused for a script error says which lines (PROTOCOL 6.1).
    return reply.ok
      ? { ...answer, ok: true }
      : { ok: false, error: reply.error || `${op} refused`, ...(Array.isArray(reply.diagnostics) ? { diagnostics: reply.diagnostics } : {}) };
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

  /** The sequence a node is running now (its telemetry `sequence` block), or null. */
  nodeSequence(node) { return node.link.ready ? node.frame?.sequence ?? null : null; }

  /** What happened to the last bundle is forgotten when the question changes (config reload, new script, new connection). */
  forgetOutcome(node) {
    node.bundleRefused = null;
    node.refusal = null;
    node.deferred = null;
    node.armedAttempt = null;
  }

  /**
   * What one node needs in order to run its part of the stand: its valves and
   * sensors, the regulators on its valves, the safety policy, the JSON
   * autosequences, and the StandScript files. `stand` holds only what the
   * controller acts on and nothing volatile (no timestamps): the controller's
   * "may this be activated while armed" test compares it, and so does the hash.
   * Alert bounds, the P&ID and the UI are not in it, so moving an alert does
   * not change the hash and does not ask for anything.
   *
   * Autosequences ARE in it: they run on the controller now, so editing one is
   * a change the controller must take. A change to sequences alone is what the
   * controller accepts while armed. With one node every node gets the same
   * sequences and scripts; per-node programs wait for cross-node scripting
   * (ARCHITECTURE 7.3).
   */
  bundleFor(node, over = {}) {
    const cfg = this.config;
    const owns = (id) => this.valveOwner.get(id) === node;
    const pick = (o, keys) => Object.fromEntries(keys.filter((k) => o[k] !== undefined && o[k] !== null).map((k) => [k, o[k]]));
    const REG = ['id', 'name', 'sensor', 'valve', 'isolationValve', 'setpoint', 'deadband', 'setpointMin', 'setpointMax',
      'deadbandMin', 'deadbandMax', 'requiresArm', 'maxOpenMs', 'minIntervalMs', 'maxOpenSeconds', 'abortAbove', 'overpressure'];
    const stand = {
      meta: { standName: cfg.meta?.standName ?? '' },
      valves: cfg.valves.filter((v) => owns(v.id)).map((v) => pick(v,
        ['id', 'name', 'safeState', 'abortState', 'requiresArm', 'momentary', 'momentaryMs', 'normallyOpen',
        'safeStateException', 'safeStateExceptionReason'])),
      sensors: cfg.sensors.filter((x) => this.sensorOwner.get(x.id) === node).map((x) => x.id),
      safety: pick(cfg.safety || {}, ['requireArmToActuate', 'autoDisarmAfterSeconds', 'linkLoss', 'abortSequenceId']),
      bangbang: (cfg.bangbang || []).filter((c) => owns(c.valve)).map((c) => pick(c, REG)),
      autosequences: structuredClone(cfg.autosequences || []),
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
    // Step budgets for the script engine (SCRIPTING 12), when the stand sets them.
    if (cfg.scripts) stand.scripts = pick(cfg.scripts, ['stepBudget', 'totalStepBudget']);
    const scripts = over.scripts ?? (this.program ? this.program.files() : {});
    // The wiring (which module and channel each sensor, coil and relay is on)
    // rides in the bundle so the controller needs no file of its own. Part of
    // the hash, and part of what the controller will not change while ARMED.
    const wiring = this.wiringSource ? this.wiringSource() : null;
    const body = wiring ? { stand, scripts, wiring } : { stand, scripts };
    const text = JSON.stringify(body);
    return { text, hash: crypto.createHash('sha256').update(text, 'utf8').digest('hex'), stand, scripts, wiring };
  }

  /**
   * The wiring file was saved (Config > Channels): send the controller the new
   * bundle, on the same rules as any other (refused or held while armed, with
   * "disarm first"), and say what became of it.
   */
  async wiringChanged() {
    for (const n of this.nodes) { this.forgetOutcome(n); }
    await Promise.all(this.nodes.map((n) => this.syncBundle(n)));
    return this.settleSync();
  }

  /**
   * Bring a node's configuration in line with this one, if it may be, and say
   * truthfully what became of it.
   *
   * Never sent to a node in ABORT or running a sequence (the controller would
   * refuse, and a refusal there is a deferral, not a verdict). While ARMED it
   * is offered once per bundle: the controller takes a change to sequences
   * alone and refuses the rest with "disarm first", which is recorded as a
   * deferral and retried when the node disarms. A refusal about the bundle
   * itself (a script that does not check, a bad regulator) is recorded with
   * its diagnostics, logged ONCE, and not retried until the config or a script
   * changes. In every case that is not "taken", `sync` stays `differs`.
   */
  async syncBundle(node) {
    if (!node.link.ready || !node.caps.has('bundle')) return;
    // One upload at a time, but a request that arrives mid-upload (a script saved while the
    // last bundle is still being taken) is not dropped: it runs when this one is done.
    if (node.syncing) { node.resync = true; return; }
    let bundle;
    try { bundle = this.bundleFor(node); } catch (err) { this.log('error', `Bundle for "${node.id}": ${err.message}`, 'bundle'); return; }
    const changedTarget = node.bundleWanted !== bundle.hash;
    node.bundleWanted = bundle.hash;
    if (node.bundleHash === bundle.hash) { node.deferred = null; node.refusal = null; return; }
    if (node.bundleRefused === bundle.hash) return;

    const defer = (reason, quiet) => {
      const first = node.deferred?.hash !== bundle.hash || node.deferred?.reason !== reason;
      node.deferred = { hash: bundle.hash, reason };
      if (first && !quiet) {
        this.log('warn', `Node "${node.id}" is running a different configuration: ${reason}. ` +
          'It takes the new one when that is over (the Config page and the Scripts tab show it as differing until then).', 'bundle');
      }
      this.touchScripts();
      this.emit('telemetry', this.snapshot());
    };
    if (node.abort.active) return defer('it is in ABORT', !changedTarget);
    if (this.nodeSequence(node)) return defer('a sequence is running', !changedTarget);
    if (node.armed) {
      if (node.armedAttempt === bundle.hash) return;
      node.armedAttempt = bundle.hash;
    }

    node.syncing = true;
    try {
      const res = await this.ask(node, 'bundle.activate', { text: bundle.text, hash: bundle.hash }, 'gc', 5000);
      if (res.ok) {
        node.bundleHash = res.hash ?? bundle.hash;
        node.deferred = null;
        node.refusal = null;
        node.armedAttempt = null;
        // Awaited: a save answers with the sequence list the controller now has.
        await this.refreshSequences(node);
      } else if (res.unknown) {
        // No answer: it may have been taken. The next frame's bundleHash says.
        node.armedAttempt = null;
        defer('the controller did not answer the upload', false);
      } else if (isDeferral(res.error) && !res.diagnostics?.length) {
        defer(res.error, false);
      } else {
        node.bundleRefused = bundle.hash;
        node.deferred = null;
        const diagnostics = Array.isArray(res.diagnostics) ? res.diagnostics : [];
        node.refusal = { hash: bundle.hash, error: res.error, diagnostics, at: Date.now() };
        // One line, however many diagnostics there are: they are on the Scripts tab, with file and line.
        const errors = diagnostics.filter((d) => d.severity !== 'warning').length;
        this.log('error', `Node "${node.id}" refused the configuration: ${res.error}` +
          (errors ? ` — ${errors} problem${errors === 1 ? '' : 's'}, see the Scripts tab` : ''), 'bundle');
      }
    } finally {
      node.syncing = false;
    }
    this.touchScripts();
    this.emit('telemetry', this.snapshot());
    if (node.resync) { node.resync = false; await this.syncBundle(node); }
  }

  /** A node that was waiting for the stand to go idle or disarm tries again. */
  retryDeferred(node) {
    if (node.deferred) this.syncBundle(node);
  }

  /** 'in-sync' | 'differs' | null (the node does not take bundles, or is down). */
  syncState(node) {
    if (!node.link.ready || !node.caps.has('bundle') || !node.bundleWanted) return null;
    return node.bundleHash === node.bundleWanted ? 'in-sync' : 'differs';
  }

  /** Why a node differs, for the sync chip and the Scripts tab: { state, reason, refused, diagnostics }. */
  syncDetail(node) {
    const state = this.syncState(node);
    const refusal = node.bundleRefused && node.bundleRefused === node.bundleWanted ? node.refusal : null;
    const reason = state !== 'differs' ? null
      : refusal ? refusal.error
        : node.deferred?.hash === node.bundleWanted ? node.deferred.reason
          : node.syncing ? 'sending to the controller'
            : node.armed ? 'the controller is ARMED' : 'not yet sent';
    return {
      state, reason, refused: Boolean(refusal),
      diagnostics: refusal ? refusal.diagnostics.length : 0,
    };
  }

  /**
   * Wait (up to `ms`) for every node's bundle to be settled one way or the
   * other: taken, refused or deferred. A config save answers with what became
   * of it, not with "saved", so the Config page never claims an application
   * the controller did not make.
   */
  async settleSync(ms = 2500) {
    const settled = () => this.nodes.every((n) => {
      if (!n.link.ready || !n.caps.has('bundle')) return true;
      if (n.syncing) return false;
      const wanted = this.bundleFor(n).hash;
      return n.bundleHash === wanted || n.bundleRefused === wanted || n.deferred?.hash === wanted;
    });
    const end = Date.now() + ms;
    while (Date.now() < end && !settled()) await new Promise((r) => setTimeout(r, 25));
    return this.nodes.filter((n) => n.link.ready && n.caps.has('bundle')).map((n) => ({ node: n.id, ...this.syncDetail(n) }));
  }

  // -------------------------------------------------------------- SCRIPTS ----

  /** Bumped whenever the files, their check or the sync outcome changed: browsers refetch /api/scripts on it. */
  touchScripts() { this.scriptsRev = (this.scriptsRev || 0) + 1; }

  /** A script file changed (saved here or edited on disk): check it, and sync on the config rules. */
  onScriptsChanged(names, how) {
    // A save already logged its own command line; an edit made elsewhere says where it came from.
    if (how !== 'save') this.log('info', `Scripts changed on disk: ${names.join(', ')}`, 'scripts');
    this.touchScripts();
    for (const n of this.nodes) { this.forgetOutcome(n); }
    this.scriptsWork = Promise.all([
      this.recheck(),
      ...this.nodes.map((n) => this.syncBundle(n)),
    ]).catch((err) => this.log('error', `Scripts: ${err.message}`, 'scripts'));
    this.writeStub();
    return this.scriptsWork;
  }

  /**
   * Check a set of script files against the stand: by the connected
   * controller when there is one (`bundle.check`, which also runs everything
   * activation would refuse), otherwise by the local copy of the same checker.
   * `files` overrides what is on disk, so the editor can check unsaved text.
   */
  async checkScripts({ files } = {}) {
    const node = this.nodesWith('bundle')[0] ?? null;
    const target = node ?? this.nodes[0];
    const bundle = this.bundleFor(target, files ? { scripts: files } : {});
    let out;
    if (node) {
      const res = await this.ask(node, 'bundle.check', { text: bundle.text, hash: bundle.hash }, 'gc', 10000);
      out = res.ok
        ? { valid: Boolean(res.valid), diagnostics: res.diagnostics || [], summary: res.summary || null, error: res.error || null }
        : { valid: false, diagnostics: res.diagnostics || [], summary: null, error: res.error };
      out.via = 'controller';
    } else {
      const checker = this.localChecker ?? (async (f, stand) => (await import('./local-check.js')).checkLocally({ root: this.root, files: f, stand }));
      out = { ...(await checker(bundle.scripts, bundle.stand)), via: 'local' };
    }
    return { ...out, hash: bundle.hash, at: Date.now() };
  }

  /** Check the files on disk and keep the answer for the Scripts tab. The newest request wins. */
  async recheck() {
    if (!this.program) return null;
    const mine = ++this.checkSeq;
    let result;
    try { result = await this.checkScripts(); }
    catch (err) { result = { valid: false, diagnostics: [], summary: null, error: err.message, via: 'local', at: Date.now() }; }
    if (mine !== this.checkSeq) return this.lastCheck;
    this.lastCheck = result;
    this.writeStub();
    this.touchScripts();
    this.emit('telemetry', this.snapshot());
    return result;
  }

  /** The editor stub: every tag a script may name, from the stand config and the last good check. */
  writeStub() {
    if (!this.program) return;
    try { this.program.writeStub(buildStub({ config: this.config, names: this.lastCheck?.summary?.names ?? {}, summary: this.lastCheck?.summary ?? null })); }
    catch { /* an editor convenience; never worth a failure */ }
  }

  /** `GET /api/scripts`. */
  scriptsStatus() {
    const files = this.program ? this.program.list().map((f) => ({ ...f, source: this.program.read(f.name) })) : [];
    return {
      available: Boolean(this.program),
      dir: this.program ? this.program.dir : null,
      capable: this.nodes.some((n) => n.caps.has('scripts')) || this.driverName.startsWith('crio'),
      running: this.sequencer.running,
      rev: this.scriptsRev || 0,
      files,
      check: this.lastCheck,
      sync: this.nodes.filter((n) => n.caps.has('bundle') || n.link.ready).map((n) => ({
        node: n.id, ...this.syncDetail(n),
        refusal: n.bundleRefused && n.bundleRefused === n.bundleWanted ? n.refusal : null,
      })),
    };
  }

  /**
   * Save one script file. Refused while a sequence runs, as a config save is:
   * the running sequence is mid-way through a program that is being
   * executed right now. The save is a change like a config change: checked and
   * synced (never into ABORT, a running sequence, or an armed controller that
   * will not take it), and the answer says what became of it.
   */
  async saveScript(name, source, who = 'operator') {
    if (!this.program) return { ok: false, error: 'This stand has no scripts folder' };
    if (this.sequencer.running) return { ok: false, error: 'Cannot change scripts while a sequence is running' };
    const res = this.program.save(name, source);
    if (!res.ok) return res;
    if (res.changed) this.log('command', `Script ${name} saved`, who);
    await this.scriptsWork;
    await this.settleSync(3000);
    return { ...res, check: this.lastCheck, sync: this.nodes.map((n) => ({ node: n.id, ...this.syncDetail(n) })) };
  }

  /** The node that carries a name (a parameter or a rule), else the first that can. */
  scriptNode(kind, name) {
    const nodes = this.nodesWith('scripts');
    return nodes.find((n) => n.frame?.[kind] && name in n.frame[kind]) ?? nodes[0] ?? null;
  }

  async setParam(name, value, source = 'operator') {
    const node = this.scriptNode('params', name);
    if (!node) return this.nodes.some((n) => !n.link.ready) ? { ok: false, error: 'The controller is not connected' } : notAvailable('Script parameters');
    const v = typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value)) ? Number(value) : value;
    const res = await this.ask(node, 'param.set', { name, value: v }, source);
    if (res.ok) this.touchScripts();
    return res;
  }

  async ruleEnable(name, enabled, source = 'operator') {
    const node = this.scriptNode('rules', name);
    if (!node) return this.nodes.some((n) => !n.link.ready) ? { ok: false, error: 'The controller is not connected' } : notAvailable('Script rules');
    return this.ask(node, 'rule.enable', { name, enabled: Boolean(enabled) }, source);
  }

  // ------------------------------------------------------------ SEQUENCES ----

  /** seq.list: every sequence the active bundle defines, hidden ones included. */
  async refreshSequences(node) {
    if (!node.link.ready || !node.caps.has('sequences')) return;
    const res = await this.ask(node, 'seq.list', {}, 'gc');
    if (res.ok && Array.isArray(res.sequences)) node.seqList = res.sequences;
    this.emit('telemetry', this.snapshot());
  }

  /** The script sequences the controllers report, in the shape the sidebar draws (config autosequences come from the config). */
  scriptSequences() {
    return this.nodes.flatMap((n) => n.seqList.filter((s) => s.source === 'script').map((s) => ({
      id: s.id, name: s.label || s.name || s.id, abbrev: s.abbrev || s.label || s.id, description: s.description || '',
      style: s.style || 'normal', requiresArm: s.requiresArm !== false, confirm: Boolean(s.confirm),
      keybind: s.keybind || null, hidden: Boolean(s.hidden), source: 'script', node: n.id,
    })));
  }

  /** The telemetry `sequence` block of whichever node is running one, or null. */
  runningSequence() {
    for (const n of this.nodes) { const s = this.nodeSequence(n); if (s) return { ...s, node: n.id }; }
    return null;
  }

  /** The `scripts` part of the snapshot: what the Scripts tab's live column draws. */
  programSnapshot() {
    const out = { rev: this.scriptsRev || 0, rules: {}, vars: {}, params: {}, faults: [], sync: [] };
    for (const n of this.nodes) {
      const f = n.link.ready ? n.frame : null;
      if (f) {
        Object.assign(out.rules, f.rules || {});
        Object.assign(out.vars, f.vars || {});
        Object.assign(out.params, f.params || {});
        for (const x of f.faults || []) out.faults.push({ ...x, node: n.id });
      }
      if (n.link.ready && n.caps.has('bundle')) out.sync.push({ node: n.id, ...this.syncDetail(n) });
    }
    return out;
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
    // --- sequences: requests to the controller that runs them -------------------
    // The sequencer lived in this process on the legacy drivers; here it is the
    // controller's engine (script/engine.py), and this is the surface the
    // sidebar, the recorder and index.js were written against. `snapshot()`
    // keeps the legacy shape and is built from the telemetry `sequence` block,
    // which is null while idle. Nothing is predicted: after a request the screen
    // shows what the next frame (or the reply's state) says.
    const self = this;
    const seqNode = (id) => {
      const ready = this.nodesWith('sequences');
      return ready.find((n) => n.seqList.some((s) => s.id === id)) ?? ready[0] ?? null;
    };
    const noSequenceNode = () => (this.nodes.some((n) => !n.link.ready)
      ? { ok: false, error: `Node "${this.nodes.find((n) => !n.link.ready).id}" is not connected` }
      : notAvailable('Sequences'));
    const idleSequence = () => ({ running: false, id: null, name: null, t: 0, duration: 0, step: 0, steps: 0 });
    this.sequencer = {
      get running() { return Boolean(self.runningSequence()); },
      /** `cfg.id` is what the recorder writes into its sequence column. */
      get active() {
        const r = self.runningSequence();
        return r ? { cfg: { id: r.id, name: r.name }, source: r.source, node: r.node } : null;
      },
      // Whether a sequence is holding a valve is on the valve's `owner` label from the controller.
      ownsValve: () => false,
      start: async (id, source = 'operator') => {
        const node = seqNode(id);
        if (!node) return noSequenceNode();
        const res = await this.ask(node, 'seq.start', { id }, source);
        return res.ok ? { ok: true } : res;
      },
      stop: async (reason = 'Stopped by operator', source = 'operator') => {
        const node = this.nodes.find((n) => this.nodeSequence(n)) ?? this.nodesWith('sequences')[0];
        if (!node) return noSequenceNode();
        const res = await this.ask(node, 'seq.stop', { reason }, source);
        return res.ok ? { ok: true } : res;
      },
      /**
       * Answer a hold point. The token is the one the telemetry showed when the
       * button was drawn; the controller refuses one that is not the CURRENT
       * hold's, so a stale click cannot release a later hold.
       */
      proceed: async ({ token } = {}, source = 'operator') => {
        if (typeof token !== 'string' || !token) return { ok: false, error: 'A hold point needs its token (reload the page)' };
        const node = this.nodes.find((n) => this.nodeSequence(n)) ?? this.nodesWith('sequences')[0];
        if (!node) return noSequenceNode();
        const res = await this.ask(node, 'seq.proceed', { token }, source);
        return res.ok ? { ok: true } : res;
      },
      // PANDA stored one sequence at a time and ran it itself. The controller runs every sequence.
      sendToPanda: async () => ({ ok: false, error: 'Sending a sequence to the PANDA is not used on the cRIO driver: every sequence runs on the controller' }),
      snapshot: () => {
        const r = self.runningSequence();
        if (!r) return idleSequence();
        const h = r.hold;
        return {
          running: true, id: r.id, name: r.name, style: r.style, source: r.source, t: r.t,
          hold: h ? { label: h.label, waited: h.waited, timeout: h.timeout, kind: h.kind, token: h.token } : null,
          gates: r.gates ?? 0, duration: r.duration, step: r.step, steps: r.steps, nextAt: r.nextAt,
          file: r.file, line: r.line, waiting: r.waiting, stack: r.stack ?? [], guards: r.guards ?? [],
        };
      },
    };

    // --- the COPV Press Tool, as a script with hold points (MIGRATION_PLAN 3.8) ---
    // The legacy tool was press-step.js: a click is one setpoint step of the GN2
    // loop, ended by the server on target or timeout. On the cRIO the same walk
    // is the script sequence `copv_press`: each step is a `hold_point` (the
    // operator's Proceed), then the loop is enabled to that step's target and the
    // sequence waits for the bus. So `pressStep` here is a thin ADAPTER over the
    // sequencer rather than a second state machine: start() starts the sequence
    // or answers its hold point, stop() and vent() are the tool's own safe-side
    // actions (sequence halted, GN2 loop off, GROUND GN2 PRESS shut, and for vent
    // GN2 VENT open), and snapshot() reports the sequence in the fields the panel
    // reads. The panel itself talks to the sequence directly (sequence start and
    // proceed routes) and uses this only for stop, vent and the target/step it
    // shows, which the script publishes as the variables copv_target, copv_step
    // and copv_steps.
    const scriptVar = (name) => {
      for (const n of this.nodes) if (n.link.ready && n.frame?.vars && name in n.frame.vars) return n.frame.vars[name];
      return null;
    };
    const hasCopv = () => this.scriptSequences().some((s) => s.id === COPV_SEQUENCE);
    const copvRunning = () => { const r = this.runningSequence(); return r && r.id === COPV_SEQUENCE ? r : null; };
    this.pressStep = {
      start: async (_args, source = 'operator') => {
        if (!hasCopv()) return notAvailable('The COPV press sequence');
        const r = copvRunning();
        if (!r) return this.sequencer.start(COPV_SEQUENCE, source);
        if (r.hold?.kind !== 'point') return { ok: false, error: 'The COPV press sequence is not at a hold point' };
        return this.sequencer.proceed({ token: r.hold.token }, source);
      },
      stop: async (reason = 'stopped by operator', source = 'operator') => {
        if (copvRunning()) await this.sequencer.stop(reason, source);
        const cfg = this.config.gn2Press;
        if (cfg) {
          if (this.gn2Press.snapshot().enabled) await this.gn2Press.set({ enabled: false }, source);
          const iso = cfg.isolationValve;
          if (iso && this.valveStates[iso] !== undefined && this.valveStates[iso] !== 'closed') await this.commandValve(iso, 'closed', { source });
        }
        return { ok: true };
      },
      vent: async (source = 'operator') => {
        await this.pressStep.stop('vent', source);
        if (!this.configStore.valve(VENT_VALVE)) return { ok: false, error: `This stand has no ${VENT_VALVE} valve` };
        return this.commandValve(VENT_VALVE, 'open', { source });
      },
      snapshot: () => {
        const loop = this.gn2Press.snapshot();
        if (!loop.available || !hasCopv()) {
          return { available: false, valve: null, isolation: null, sensor: null, vent: null, maxStepMs: 0, active: null, last: null };
        }
        const r = copvRunning();
        return {
          available: true, script: true, sequence: COPV_SEQUENCE,
          valve: loop.valve, isolation: loop.isolationValve, sensor: loop.sensor, vent: VENT_VALVE,
          maxStepMs: 0, active: null, last: null,
          running: Boolean(r),
          hold: r?.hold?.kind === 'point' ? { label: r.hold.label, token: r.hold.token, waited: r.hold.waited } : null,
          target: scriptVar('copv_target'), step: scriptVar('copv_step'), steps: scriptVar('copv_steps'),
          confirm: Boolean(this.scriptSequences().find((s) => s.id === COPV_SEQUENCE)?.confirm),
        };
      },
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
      // Whether the controller is running the configuration on this screen,
      // and why not when it is not (a refusal, or waiting for disarm / idle).
      sync: this.syncState(node),
      syncReason: this.syncDetail(node).reason,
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
      // The owning node is down: the last state is kept for the record, but is not current.
      if (owningNode && !owningNode.link.ready) valves[v.id].unknown = true;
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
      // ARM is the relay that powers the valve channels: disarmed, nothing can be energized (screens lock those controls).
      armPower: true,
      abort: this.abortState,
      alerts: { ...this.alertsMuted },
      driver: this.driverStatus(),
      valves,
      sensors,
      controllers,
      tankLevelTares: { ...this.tankLevelTares },
      sequence: this.sequencer.snapshot(),
      // Script sequences the controller reports (the config's autosequences come from the config).
      scriptSequences: this.scriptSequences(),
      // Rules, trips, variables, parameters, faults and sync state: the Scripts tab's live column.
      program: this.programSnapshot(),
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
