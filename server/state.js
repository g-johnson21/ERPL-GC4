/**
 * state.js — the stand controller: authoritative state, interlocks, tick loop.
 *
 * SAFETY MODEL
 *   DISARMED  valves whose `requiresArm` is true cannot be opened. Commands
 *             toward a valve's configured safeState are ALWAYS permitted, so
 *             an operator can always make the stand safer, never less safe.
 *   ARMED     full manual and sequence control.
 *   ABORT     latched. Every actuator is driven to its `abortState`. Only
 *             safe-direction commands are accepted until the abort is cleared.
 *
 * The browser is a view, never the authority. Every interlock lives here, so a
 * stale tab, a lost network link, or a second operator on another laptop
 * cannot bypass a rule.
 */
import { EventEmitter } from 'node:events';
import { BangBangBank } from './bangbang.js';
import { Sequencer } from './sequencer.js';
import { Recorder } from './recorder.js';
import { PressStep } from './press-step.js';
import { GoxPurge } from './gox-purge.js';
import { Gn2Press } from './gn2-press.js';
import { LoopClock } from './loop-clock.js';

const MAX_EVENTS = 500;

export class StandController extends EventEmitter {
  constructor(configStore, driver, baseDir) {
    super();
    this.setMaxListeners(0);
    this.configStore = configStore;
    this.driver = driver;
    this.baseDir = baseDir;

    this.armed = false;
    this.armedAt = 0;
    this.abortState = { active: false, reason: null, at: 0 };
    // Out-of-bounds PT alerts are raised in the browser, from the thresholds
    // in config. The MUTE lives here so it is one decision for every operator
    // station and survives a page reload — a mute that came undone every time
    // someone switched to the P&ID would be no mute at all.
    this.alertsMuted = { muted: false, at: 0, by: null };

    this.valveStates = {};      // id -> 'open' | 'closed'
    this.valveMeta = {};        // id -> {at, source}
    this.readings = {};         // id -> engineering value
    this.history = new Map();   // id -> RingBuffer
    this.events = [];
    this.eventSeq = 0;
    this.momentaryTimers = new Map();
    // Tank id -> psi subtracted from that tank's bottom-minus-ullage delta
    // before it is turned into inches. Kept here rather than in the browser so
    // every operator station shows one level, and separate from sensor tares
    // because it corrects the PAIR, not either transducer.
    this.tankLevelTares = {};
    this.tickCount = 0;
    this.lastBroadcast = 0;

    this.bangbang = new BangBangBank(this);
    this.sequencer = new Sequencer(this);
    this.recorder = new Recorder(this, baseDir);
    this.pressStep = new PressStep(this);
    this.goxPurge = new GoxPurge(this);

    this.initFromConfig();
    this.gn2Press = new Gn2Press(this);

    configStore.on('reload', (_cfg, changed = []) => {
      this.initFromConfig(true);
      this.pruneTankLevelTares();
      this.bangbang.sync();
      this.gn2Press.sync();
      // Re-assert the bang-bang config on the board. A reload can change a
      // setpoint, and a board still holding the previous one is the exact
      // divergence the CFG_PUSH echo exists to catch. This is also what makes
      // an ARMED reconfiguration honest: the board is holding values from the
      // old file until this line runs.
      //
      // Skipped when the save moved nothing the board holds — retuning an
      // alert bound mid-test should not put config traffic on the link to a
      // board that is regulating.
      const boardUntouched = changed.length > 0 &&
        changed.every((k) => ['autosequences', '$schema', 'alertBounds', 'alerts', 'ops'].includes(k));
      if (!boardUntouched) this.bangbang.pushAll('reload');
      this.log('info',
        changed.length
          ? `Configuration reloaded — ${changed.join(', ')}`
          : 'Configuration reloaded',
        'system');
      // The section list goes on to the browsers, which need it to decide
      // between updating in place and rebuilding. See IN_PLACE_SECTIONS.
      this.emit('config-reload', this.config, changed);
    });

    // Recording is an OPERATOR decision, start to finish. Sequences used to
    // open and close files on their own, and both halves of that hurt: a
    // sequence that opened a file split one test across two traces, and one
    // that closed a file ended the recording seconds after cutoff, while the
    // stand was still pressurized and still the interesting part. A sequence
    // may write notes into whatever file is open — see `noteEvent` — and
    // that is the whole of its authority over recording.
  }

  get config() { return this.configStore.get(); }

  /** Drop level tares for tanks the config no longer defines a level for. */
  pruneTankLevelTares() {
    const live = new Set(this.levelTanks().map((c) => c.id));
    for (const id of Object.keys(this.tankLevelTares)) {
      if (!live.has(id)) delete this.tankLevelTares[id];
    }
  }

  initFromConfig(isReload = false) {
    const cfg = this.config;
    const historyLen = Math.max(60, Math.ceil(cfg.telemetry.historySeconds * cfg.telemetry.streamRateHz));

    for (const v of cfg.valves) {
      if (!(v.id in this.valveStates)) {
        this.valveStates[v.id] = v.safeState;
        this.valveMeta[v.id] = { at: Date.now(), source: 'init' };
      }
    }
    // Drop valves that no longer exist in the config.
    for (const id of Object.keys(this.valveStates)) {
      if (!cfg.valves.some((v) => v.id === id)) {
        delete this.valveStates[id];
        delete this.valveMeta[id];
      }
    }

    for (const s of cfg.sensors) {
      if (!this.history.has(s.id)) this.history.set(s.id, new RingBuffer(historyLen));
    }
    for (const id of [...this.history.keys()]) {
      if (!cfg.sensors.some((s) => s.id === id)) this.history.delete(id);
    }

    if (!isReload) this.log('info', `Loaded stand "${cfg.meta.standName}" — ${cfg.valves.length} actuators, ${cfg.sensors.length} sensors`, 'system');
  }

  async start() {
    await this.driver.init(this.config);
    this.log('info', `Hardware driver: ${this.driver.status.name} (${this.driver.status.detail})`, 'system');

    // Push every actuator to its configured safe state on startup.
    this.safeAll('system');

    // And push the bang-bang configuration, so the board holds the setpoints
    // this config file describes rather than whatever survived its last power
    // cycle. Nothing is enabled by this — it only means that when someone does
    // enable a side, the values it starts on are the ones on screen.
    this.bangbang.attach();
    this.bangbang.pushAll('system');

    // Not setInterval: on Windows that runs a 50 Hz loop at ~33 Hz. The clock
    // also ticks on fresh DAQ data, so each tick sees a value that just
    // landed. See loop-clock.js.
    this.clock = new LoopClock({ hz: this.config.telemetry.sampleRateHz, onTick: () => this.tick() });
    this.driver.setDataListener?.(() => this.clock.poke());
    this.clock.start();
    this.log('info', `Control loop running at ${this.config.telemetry.sampleRateHz} Hz`, 'system');
  }

  tick() {
    const now = Date.now();
    this.tickCount++;

    // Mid-rewire the old driver is closed and the new one not yet open; the
    // readings simply hold for that second rather than reading a dead port.
    if (!this.rewiring) try {
      const fresh = this.driver.read();
      if (fresh) {
        for (const [id, value] of Object.entries(fresh)) {
          if (Number.isFinite(value)) this.readings[id] = value;
        }
      }
    } catch (err) {
      this.log('error', `Sensor read failed: ${err.message}`, 'driver');
    }

    this.bangbang.update(this.readings, now);
    this.sequencer.update(this.readings, now);
    // The GN2 loop before the press step, so a step reads the loop as it
    // stands after this tick's overpressure check.
    this.gn2Press.update(this.readings, now);
    this.pressStep.update(this.readings, now);
    this.goxPurge.update(this.readings, now);
    this.recorder.sample(now, this.readings);

    const autoDisarm = this.config.safety.autoDisarmAfterSeconds;
    if (this.armed && autoDisarm > 0 && now - this.armedAt > autoDisarm * 1000 && !this.sequencer.running) {
      this.setArmed(false, 'auto-disarm timer');
    }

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

  // ---------------------------------------------------------------- ARM ----

  setArmed(armed, source = 'operator') {
    armed = Boolean(armed);
    if (armed && this.abortState.active) {
      return { ok: false, error: 'Cannot ARM while the stand is in ABORT — clear the abort first' };
    }
    if (armed === this.armed) return { ok: true, armed };

    this.armed = armed;
    this.armedAt = Date.now();

    if (!armed && this.sequencer.active?.panda) this.sequencer.stop('Stand disarmed', source);

    // Mirror ARM to hardware that keeps its own arm latch (the PANDA board),
    // so a disarmed stand cannot actuate even if a command somehow bypasses
    // the interlocks above. Never let a driver fault block the DISARM path.
    try {
      this.driver.setArmed?.(armed);
    } catch (err) {
      this.log('error', `Driver failed to ${armed ? 'arm' : 'disarm'}: ${err.message}`, 'driver');
      if (armed) {
        this.armed = false;
        return { ok: false, error: `Hardware arm failed: ${err.message}` };
      }
    }

    if (armed) {
      this.log('arm', '*** STAND ARMED *** — actuators are live', source);
    } else {
      this.log('arm', 'STAND DISARMED', source);
      this.goxPurge.disable('stand disarmed', 'disarm', { quiet: true });
      this.gn2Press.disable('stand disarmed', 'disarm', { quiet: true });
      // Disarming drops closed-loop control; it does not move valves by itself.
      this.bangbang.setAll({ enabled: false }, 'disarm');
    }
    this.emit('telemetry', this.snapshot());
    return { ok: true, armed: this.armed };
  }

  // -------------------------------------------------------------- VALVES ----

  /** Command one valve. Returns {ok, error}. Enforces all interlocks. */
  commandValve(id, state, opts = {}) {
    const valve = this.configStore.valve(id);
    if (!valve) return { ok: false, error: `Unknown valve "${id}"` };
    if (state !== 'open' && state !== 'closed') return { ok: false, error: 'state must be "open" or "closed"' };

    const source = opts.source || 'operator';
    const safeDirection = state === valve.safeState;

    // A valve the PANDA's own regulator is driving has exactly one controller,
    // and it is not this one. Sending `S<ch>` at it here would put a second
    // command source on the same solenoid with no arbitration between them —
    // the failure mode HANDOVER_COMMS.md §5.7 documents in the previous ground
    // station, where a browser loop and the firmware fought over a press
    // valve while reading two different transducers.
    //
    // `internal` paths (safeAll, abort states, startup) are exempt: they are
    // driving everything to a known state, and a board-owned valve reasserting
    // itself afterwards is visible in the heartbeat.
    if (!opts.internal) {
      if (this.sequencer.ownsValve(id)) {
        return { ok: false, error: `${valve.name} is driven by the Panda autosequencer — stop the sequence first` };
      }
      // PB6 under the GOX purge controller: a hand OPEN is refused, a hand
      // CLOSE is taken as "stop purging" and turns the controller off.
      const purge = this.goxPurge.handCommand(id, state, source);
      if (!purge.ok) return purge;
      // GN2 BANG-BANG PRESS under the software GN2 loop, and the GN2
      // overpressure close holding both GN2 press valves shut.
      const gn2 = this.gn2Press.handCommand(id, state, source);
      if (!gn2.ok) return gn2;
      const owner = this.bangbang.ownedValves().get(id);
      if (owner) {
        return {
          ok: false,
          error: `${valve.name} is driven by the board's bang-bang loop (${owner.name || owner.id}) — ` +
                 `disable that controller before commanding this valve by hand`,
        };
      }
    }

    if (!safeDirection) {
      // Steps *of the abort sequence itself* may drive valves away from their
      // safe state (a purge, say). An operator command that merely arrives
      // while that sequence runs must still be blocked, so the bypass is
      // scoped to commands issued by the sequencer, not to the time window.
      const abortSeqId = this.config.safety.abortSequenceId;
      const fromAbortSequence = opts.fromSequence && this.sequencer.active?.cfg.id === abortSeqId;
      if (this.abortState.active && !opts.fromAbort && !fromAbortSequence) {
        return { ok: false, error: 'Stand is in ABORT — clear the abort to command this valve' };
      }
      // `force`: a gate's "Set valve states" fail action, which an operator
      // configured to happen whatever the stand's state (forceValves).
      if (this.config.safety.requireArmToActuate && valve.requiresArm && !this.armed && !opts.force) {
        return { ok: false, error: `${valve.name} requires the stand to be ARMED` };
      }
    }

    if (this.rewiring) {
      return { ok: false, error: 'Hardware is reconnecting after a wiring change — try again in a moment' };
    }

    const previous = this.valveStates[id];
    try {
      this.driver.setValve(valve, state);
    } catch (err) {
      // `quiet` callers (safeAll) aggregate failures into a single line.
      if (!opts.quiet) {
        this.log('error', `Driver failed to command ${id}: ${err.message}`, source);
      }
      return { ok: false, error: `Driver error: ${err.message}` };
    }

    this.valveStates[id] = state;
    // `at` is when the valve entered the position it is in, which the UI
    // shows as "open for 2m 14s". Re-commanding the position it already holds
    // (safe-all, a sequence step that repeats one) does not move it, so it
    // does not restart that clock either.
    if (previous !== state || !this.valveMeta[id]) this.valveMeta[id] = { at: Date.now(), source };

    // `quietLog`: the GN2 loop's own pulses, which would bury the log at the
    // rate it cycles. They are still recorded with the valve state.
    if (opts.quietLog) {
      // nothing
    } else if (previous !== state && !opts.internal) {
      this.log('command', `${valve.id} (${valve.name}) -> ${state.toUpperCase()}`, source);
    } else if (previous !== state && opts.internal) {
      this.log('control', `${valve.id} -> ${state.toUpperCase()}`, source);
    }

    // Momentary actuators (igniters, pyro) auto-revert.
    const existing = this.momentaryTimers.get(id);
    if (existing) { clearTimeout(existing); this.momentaryTimers.delete(id); }
    if (valve.momentary && state === 'open') {
      const t = setTimeout(() => {
        this.momentaryTimers.delete(id);
        this.commandValve(id, valve.safeState, { source: 'momentary-timeout' });
      }, valve.momentaryMs);
      t.unref?.();
      this.momentaryTimers.set(id, t);
    }

    this.emit('valve-change', id, state);
    return { ok: true, state };
  }

  toggleValve(id, opts = {}) {
    const current = this.valveStates[id];
    if (current === undefined) return { ok: false, error: `Unknown valve "${id}"` };
    return this.commandValve(id, current === 'open' ? 'closed' : 'open', opts);
  }

  safeAll(source = 'operator') {
    if (this.sequencer.active?.panda) this.sequencer.stop('Safe all actuators', source);
    this.gn2Press?.disable('safe all', source, { quiet: true });
    // A driver fault here fails identically for every valve, so collapse the
    // repeats into one line: thirteen copies of the same error buries the
    // rest of the startup log without adding information.
    const failures = [];
    for (const v of this.config.valves) {
      const res = this.commandValve(v.id, v.safeState, {
        source, internal: true, fromAbort: true, quiet: true,
      });
      if (!res.ok) failures.push(`${v.id}: ${res.error}`);
    }
    this.driver.safeAll?.();

    if (failures.length) {
      const distinct = [...new Set(failures.map((f) => f.split(': ').slice(1).join(': ')))];
      this.log('error',
        `SAFE STATE incomplete — ${failures.length}/${this.config.valves.length} actuators failed (${distinct.join('; ')})`,
        source);
    } else {
      this.log('command', 'ALL ACTUATORS -> SAFE STATE', source);
    }
  }

  /**
   * Swap in a driver built from new wiring, while disarmed.
   *
   * The old driver is closed first: the new one opens the same serial port and
   * the same DAQ chassis, and neither can be held twice. Closing the PANDA
   * drives every output safe on the board, so this ends with a safeAll that
   * brings the server's idea of each valve back in line with the copper — and
   * puts every actuator on its NEW channel in its safe state.
   *
   * Throws if the new driver will not start; it has been closed again by then
   * and `this.driver` is the closed old one, for the caller to rebuild.
   */
  async replaceDriver(next, source = 'operator') {
    this.rewiring = true;
    try {
      try {
        await this.driver.close?.();
      } catch (err) {
        this.log('warn', `Closing the old hardware driver failed: ${err.message}`, 'driver');
      }
      try {
        await next.init(this.config);
      } catch (err) {
        await next.close?.().catch(() => {});
        throw err;
      }
      this.driver = next;
    } finally {
      this.rewiring = false;
    }
    this.driver.setDataListener?.(() => this.clock?.poke());
    this.bangbang.attach();
    this.bangbang.pushAll(source);
    this.log('info', `Hardware driver restarted on new wiring: ${this.driver.status.name} (${this.driver.status.detail})`, source);
    this.safeAll(source);
  }

  /**
   * The "Set valve states" fail action of a sequence gate. `list` holds
   * valves, [{valve, state}], and bang-bang loops, [{bangbang, enabled}] --
   * a board controller's id, or 'gn2Press' for the ground-station GN2 loop.
   *
   * In order: listed loops are turned off; a loop still holding a listed
   * valve (board bang-bang, GN2 press, GOX purge) is turned off so it cannot
   * drive the valve back; the valves are commanded past ARM, ABORT and
   * ownership; listed loops are turned on. Turning a loop OFF and setting a
   * valve always go through (bar a driver error or a hardware reconnect).
   * Turning a loop ON keeps that loop's own checks -- ARM, ABORT, a live
   * reading -- since forcing a pressurisation loop on is not a safe default.
   * Every refusal is logged. Returns them.
   */
  forceValves(list, source = 'sequencer') {
    const loops = list.filter((x) => x.bangbang !== undefined);
    const valves = list.filter((x) => x.bangbang === undefined);
    const failures = [];
    const loopName = (id) => (id === 'gn2Press'
      ? this.config.gn2Press?.name || 'GN2 press loop'
      : this.config.bangbang.find((c) => c.id === id)?.name || id);
    const setLoop = (id, enabled) => {
      if (id === 'gn2Press') {
        if (!this.gn2Press?.available) return { ok: false, error: 'this stand has no GN2 press loop' };
        if (enabled) return this.gn2Press.enable(source);
        this.gn2Press.disable('gate fail action', source, { quiet: true });
        return { ok: true };
      }
      if (!this.config.bangbang.some((c) => c.id === id)) return { ok: false, error: 'no such controller' };
      return this.bangbang.set(id, { enabled }, source);
    };

    for (const { bangbang: id } of loops.filter((x) => !x.enabled)) {
      const res = setLoop(id, false);
      if (res.ok) this.log('control', `${loopName(id)} -> OFF (gate fail action)`, source);
      else failures.push(`${id}: not turned off — ${res.error}`);
    }

    const owned = this.bangbang.ownedValves();
    const released = new Set();
    for (const { valve: id } of valves) {
      const owner = owned.get(id);
      if (owner && !released.has(owner.id)) {
        released.add(owner.id);
        this.bangbang.set(owner.id, { enabled: false }, source);
        this.log('control', `${owner.name || owner.id} turned off to set ${id}`, source);
      }
      if (this.gn2Press?.owns(id)) this.gn2Press.disable(`set ${id}`, source, { quiet: true });
      if (this.goxPurge?.owns(id)) this.goxPurge.disable(`set ${id}`, source, { quiet: true });
    }
    for (const { valve, state } of valves) {
      const res = this.commandValve(valve, state, { source, internal: true, fromAbort: true, force: true });
      if (res.ok) this.log('command', `${valve} -> ${state.toUpperCase()} (gate fail action)`, source);
      else failures.push(`${valve}: ${res.error}`);
    }

    for (const { bangbang: id } of loops.filter((x) => x.enabled)) {
      const res = setLoop(id, true);
      if (res.ok) this.log('control', `${loopName(id)} -> ON (gate fail action)`, source);
      else failures.push(`${id}: not turned on — ${res.error}`);
    }

    if (failures.length) this.log('error', `SET VALVE STATES incomplete — ${failures.join('; ')}`, source);
    return failures;
  }

  applyAbortStates(source = 'abort') {
    for (const v of this.config.valves) {
      this.commandValve(v.id, v.abortState, { source, internal: true, fromAbort: true });
    }
  }

  // ---------------------------------------------------------------- TARE ----

  /**
   * Zero sensors against their current reading, or clear an existing zero.
   *
   *   { sensors: ['PT1','PT4'] }   zero these
   *   { kind: 'pressure' }         zero every tareable sensor of that kind
   *   { ..., clear: true }         restore them to their raw calibration
   *
   * WHY THE INTERLOCKS BELOW
   *   A tare changes what every subsequent reading MEANS. Zeroing a tank
   *   transducer that is sitting at 450 psi tells the stand it is at ambient
   *   — and anything acting on that number will then try to make it 450 psi
   *   again, on top of the pressure already there. So a tare is refused while
   *   a sequence is running, and refused for any sensor an ENABLED bang-bang
   *   controller is steering on.
   *
   *   ARM alone is not a reason to refuse. Finding a drifted zero after arming
   *   is exactly when an operator needs this, and with no controller enabled
   *   and no sequence running, a tare moves a number on a screen and in the
   *   CSV, not a valve.
   */
  tare(spec = {}, source = 'operator') {
    const tareable = this.driver.tareStatus?.() || {};
    const clear = Boolean(spec.clear);

    let ids;
    if (Array.isArray(spec.sensors) && spec.sensors.length) {
      ids = spec.sensors;
    } else if (spec.kind) {
      ids = this.config.sensors.filter((s) => s.kind === spec.kind && s.id in tareable).map((s) => s.id);
      if (!ids.length) return { ok: false, error: `No tareable ${spec.kind} sensors` };
    } else {
      return { ok: false, error: 'Specify sensors[] or kind to tare' };
    }

    const unknown = ids.filter((id) => !this.configStore.sensor(id));
    if (unknown.length) return { ok: false, error: `Unknown sensor(s): ${unknown.join(', ')}` };

    if (this.sequencer.running) {
      return { ok: false, error: 'Cannot tare while a sequence is running' };
    }
    const steered = ids.filter((id) => this.config.bangbang.some(
      (c) => c.sensor === id && this.bangbang.isLive(c.id)
    ));
    if (steered.length) {
      return {
        ok: false,
        error: `${steered.join(', ')} is under active bang-bang control — disable the controller before taring it`,
      };
    }

    const res = this.driver.tareSensors?.(ids, { clear })
      ?? { ok: false, error: `The ${this.driver.status.name} driver cannot tare sensors` };
    if (!res.ok) return res;

    if (res.unsupported?.length) {
      this.log('warn', `TARE: no hardware zero for ${res.unsupported.join(', ')}`, source);
    }
    if (res.tared?.length) {
      // Loud on purpose. Every reading and every CSV row after this line means
      // something different from the ones before it, and a trace read back
      // months later has to show where that happened.
      this.log('command',
        `*** ${clear ? 'TARE CLEARED' : 'TARE'} *** ${res.tared.length} channel(s): ${res.tared.join(', ')}`,
        source);
    } else if (!res.unsupported?.length) {
      return { ok: false, error: 'Nothing was tared' };
    }

    this.emit('telemetry', this.snapshot());
    return { ok: true, tared: res.tared || [], unsupported: res.unsupported || [] };
  }

  // --------------------------------------------------- TANK LEVEL TARE ----

  /** Tank components that carry a `level` block, by id. */
  levelTanks() {
    return (this.config.pid?.components || []).filter((c) => c.type === 'tank' && c.level);
  }

  /**
   * Raw head across one tank, in psi: bottom pressure minus ullage pressure,
   * before any level tare. `null` when either end is unavailable.
   *
   * The ullage end is either a DAQ channel or the bang-bang board's own
   * transducer, and a stale board is refused — a heartbeat pressure held from
   * before a fill would tare against a number that is no longer a measurement.
   */
  tankLevelDelta(comp) {
    const bottom = this.readings[comp.level.bottomSensor];
    if (!Number.isFinite(bottom)) return null;

    let top;
    if (comp.level.topSensor) {
      top = this.readings[comp.level.topSensor];
    } else {
      const board = this.bangbang.snapshot()[comp.level.topController]?.board;
      top = board && !board.stale ? board.pressure : null;
    }
    if (!Number.isFinite(top)) return null;
    return bottom - top;
  }

  /**
   * Zero the computed tank levels, or clear that zero.
   *
   *   { tanks: ['TK-LOX'] }   zero these
   *   { }                     zero every tank configured for a level
   *   { ..., clear: true }    back to the raw delta
   *
   * This is deliberately NOT a sensor tare. It offsets the DIFFERENCE between
   * a tank's two transducers, so an empty tank reads 0 in without changing
   * what either PT reports — the bang-bang loops keep regulating on the same
   * numbers they did a moment ago, and the CSV keeps the raw pressures.
   *
   * Refused during a sequence for the same reason a sensor tare is: an
   * operator watching a level mid-test must not have the meaning of that
   * number change underneath them.
   */
  tareTankLevels(spec = {}, source = 'operator') {
    const clear = Boolean(spec.clear);
    const all = this.levelTanks();
    if (!all.length) return { ok: false, error: 'No tanks are configured for level' };

    const ids = Array.isArray(spec.tanks) && spec.tanks.length
      ? spec.tanks
      : all.map((c) => c.id);

    const known = new Map(all.map((c) => [c.id, c]));
    const unknown = ids.filter((id) => !known.has(id));
    if (unknown.length) return { ok: false, error: `Not a level tank: ${unknown.join(', ')}` };

    if (this.sequencer.running) {
      return { ok: false, error: 'Cannot tare tank levels while a sequence is running' };
    }

    const tared = [];
    const missing = [];
    for (const id of ids) {
      if (clear) {
        delete this.tankLevelTares[id];
        tared.push(id);
        continue;
      }
      const dp = this.tankLevelDelta(known.get(id));
      if (dp === null) { missing.push(id); continue; }
      this.tankLevelTares[id] = Number(dp.toFixed(4));
      tared.push(id);
    }

    if (missing.length) {
      this.log('warn', `TANK LEVEL TARE: no usable pressure pair for ${missing.join(', ')}`, source);
    }
    if (!tared.length) return { ok: false, error: 'Nothing was tared' };

    this.log('command',
      `*** TANK LEVEL ${clear ? 'TARE CLEARED' : 'TARE'} *** ${tared.join(', ')}`,
      source);

    this.emit('telemetry', this.snapshot());
    return { ok: true, tared, unavailable: missing };
  }

  // ----------------------------------------------------- SIMULATOR ONLY ----

  /**
   * Work a hand valve or set a regulator in the simulator.
   *
   *   { id: 'B2', state: 'open' } | { id: 'B2', toggle: true }
   *   { id: 'R1', psi: 180 }
   *
   * These have no channel on a real stand -- a person at the pad turns them
   * -- so the route exists only while a driver offers simControls(), and the
   * P&ID only shows the controls when the snapshot carries a `sim` block.
   * No ARM interlock: nothing here reaches an actuator the stand controls,
   * and the point is to rehearse the parts of a test that happen by hand.
   */
  simCommand(spec = {}, source = 'operator') {
    const driver = this.driver;
    if (!driver.simControls) {
      return { ok: false, error: `The ${driver.status.name} driver has no simulator controls` };
    }
    const id = String(spec.id || '');
    let result;
    if (spec.psi !== undefined) {
      result = driver.simSetRegulator(id, spec.psi);
      if (result.ok) this.log('command', `SIM ${id} (${result.name}) set to ${result.psi} psi`, source);
    } else {
      let state = spec.state;
      if (spec.toggle) {
        const current = driver.simControls().manual?.[id]?.state;
        if (!current) return { ok: false, error: `No hand valve "${id}" in the simulator` };
        state = current === 'open' ? 'closed' : 'open';
      }
      result = driver.simSetManual(id, state);
      if (result.ok) this.log('command', `SIM ${id} (${result.name}) -> ${result.state.toUpperCase()}`, source);
    }
    if (result.ok) this.emit('telemetry', this.snapshot());
    return result;
  }

  // --------------------------------------------------------------- ABORT ----

  abort(reason = 'Operator abort') {
    if (this.abortState.active) return { ok: true, alreadyAborted: true };

    this.abortState = { active: true, reason, at: Date.now() };
    this.log('abort', `*** ABORT *** ${reason}`, 'system');

    this.bangbang.setAll({ enabled: false }, 'abort');
    this.gn2Press.disable('abort', 'abort', { quiet: true });
    this.pressStep.stop('abort', 'abort');
    this.goxPurge.disable('abort', 'abort', { quiet: true });
    if (this.sequencer.running) this.sequencer.stop('abort', 'abort');

    const abortSeqId = this.config.safety.abortSequenceId;
    const abortSeq = abortSeqId && this.configStore.sequence(abortSeqId);
    if (abortSeq) {
      const res = this.sequencer.start(abortSeqId, 'abort');
      if (!res.ok) {
        this.log('error', `Abort sequence failed to start (${res.error}) — applying abort states directly`, 'abort');
        this.applyAbortStates();
      }
    } else {
      this.applyAbortStates();
    }

    this.emit('telemetry', this.snapshot());
    return { ok: true };
  }

  clearAbort(source = 'operator') {
    if (!this.abortState.active) return { ok: false, error: 'No active abort' };
    this.abortState = { active: false, reason: null, at: 0 };
    this.armed = false;
    this.log('arm', 'Abort cleared — stand is DISARMED', source);
    this.emit('telemetry', this.snapshot());
    return { ok: true };
  }

  // --------------------------------------------------------------- ALERTS ----

  /** Mute or unmute the PT alert tray on every station. Logged either way. */
  setAlertsMuted(muted, source = 'operator') {
    muted = Boolean(muted);
    if (muted === this.alertsMuted.muted) return { ok: true, muted };
    this.alertsMuted = { muted, at: Date.now(), by: source };
    this.log(muted ? 'warn' : 'info', muted ? 'PT ALERTS MUTED' : 'PT alerts unmuted', source);
    this.emit('telemetry', this.snapshot());
    return { ok: true, muted };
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

  snapshot() {
    // A `tare` field means the hardware can zero this channel; its value is
    // how much is currently being subtracted. The UI needs both — a tared
    // channel reading 0 psi looks exactly like an untared one until you say
    // so, and offering a Tare button on a sensor no device can zero would be
    // a button that does nothing.
    const tares = this.driver.tareStatus?.() || {};
    // Why a DAQ channel has no reading ('unconfigured', 'disconnected', ...),
    // when the acquisition knows. Without it a load cell with no calibration
    // was just a card of dashes.
    const daq = this.driver.channelStatus?.() || {};

    const sensors = {};
    for (const s of this.config.sensors) {
      const v = this.readings[s.id];
      sensors[s.id] = {
        v: Number.isFinite(v) ? Number(v.toFixed(4)) : null,
        status: sensorStatus(s, v),
      };
      if (Number.isFinite(tares[s.id])) sensors[s.id].tare = Number(tares[s.id].toFixed(4));
      if (daq[s.id] && daq[s.id] !== 'ok') sensors[s.id].daq = daq[s.id];
    }

    // Current sense, where the hardware measures it: confirms a coil actually
    // drew current, which a commanded state alone cannot tell you.
    const dc = this.driver.dcStatus?.() || {};

    // Valves a live bang-bang loop owns. While it does, `state` is only what
    // GC last commanded: the board is pulsing the coil and GC is not told
    // each edge, so the UI draws these as "under bang-bang" rather than
    // claiming open or closed. `bbSince` is when that ownership began.
    const owned = this.bangbang.ownedValves();
    const bbSnap = owned.size ? this.bangbang.snapshot() : {};
    const indicated = this.bangbang.indicatedValves();

    const valves = {};
    for (const v of this.config.valves) {
      valves[v.id] = { state: this.valveStates[v.id], at: this.valveMeta[v.id]?.at, source: this.valveMeta[v.id]?.source };
      if (dc[v.id]) valves[v.id].dc = dc[v.id];
      const owner = owned.get(v.id);
      if (owner) {
        valves[v.id].bb = owner.id;
        valves[v.id].bbSince = bbSnap[owner.id]?.liveSince ?? null;
      } else if (indicated.has(v.id)) {
        // On a live loop's side but still GC's to command: drawn yellow,
        // with its commanded state still shown.
        valves[v.id].bbSide = indicated.get(v.id).id;
      }
    }

    return {
      t: Date.now(),
      armed: this.armed,
      armedAt: this.armedAt,
      abort: this.abortState,
      alerts: { ...this.alertsMuted },
      driver: driverStatus(this.driver),
      valves,
      sensors,
      controllers: this.bangbang.snapshot(),
      // The psi currently subtracted from each tank's head. A tank with no
      // entry is untared; the browser turns what is left into inches.
      tankLevelTares: { ...this.tankLevelTares },
      sequence: this.sequencer.snapshot(),
      // The COPV Press Tool's one-shot actuation: in progress, and the last.
      pressStep: this.pressStep.snapshot(),
      // The software GN2 bang-bang loop the press tool drives.
      gn2Press: this.gn2Press?.snapshot() ?? { available: false },
      // Draco's GOX purge loop on PB6 / Dragon TC. `available` false elsewhere.
      goxPurge: this.goxPurge.snapshot(),
      recording: this.recorder.snapshot(),
      eventSeq: this.eventSeq,
      configVersion: this.config.meta.configVersion,
      // Hand valves and regulators the operator can work, simulator only.
      // Absent on hardware, and the P&ID draws nothing clickable without it.
      sim: this.driver.simControls?.() ?? null,
    };
  }

  historySnapshot() {
    const out = {};
    for (const [id, ring] of this.history) out[id] = ring.toArrays();
    return out;
  }

  async shutdown() {
    this.clock?.stop();
    this.driver.setDataListener?.(null);
    for (const t of this.momentaryTimers.values()) clearTimeout(t);
    if (this.recorder.active) this.recorder.stop('server shutdown', 'system');
    this.safeAll('shutdown');
    await this.driver.close?.();
  }
}

/**
 * Driver status with a `devices` list the UI can always rely on.
 *
 * Composite drivers report one entry per box (nidaq, panda); everything else
 * is a single device. Normalizing here means the header renders link
 * indicators the same way whether the stand is running on real hardware or on
 * the simulator, instead of branching on driver name.
 */
function driverStatus(driver) {
  const status = driver.status;
  if (Array.isArray(status.devices)) return status;
  return {
    ...status,
    devices: [{
      key: status.name,
      name: status.name,
      connected: Boolean(status.connected),
      required: true,
      failed: false,
      lastRxAt: status.lastRxAt ?? 0,
      waitingSince: status.waitingSince ?? null,
      rxUpdateHz: status.rxUpdateHz ?? null,
      rxFrameHz: status.rxFrameHz ?? null,
      rxCards: status.rxCards ?? null,
      lostReason: status.lostReason ?? null,
      sampleClockHz: status.sampleClockHz ?? null,
      detail: status.detail,
    }],
  };
}

/** 'ok' | 'warn' | 'danger' | 'stale' */
export function sensorStatus(sensor, value) {
  if (!Number.isFinite(value)) return 'stale';
  if (sensor.dangerHigh != null && value >= sensor.dangerHigh) return 'danger';
  if (sensor.dangerLow != null && value <= sensor.dangerLow) return 'danger';
  if (sensor.warnHigh != null && value >= sensor.warnHigh) return 'warn';
  if (sensor.warnLow != null && value <= sensor.warnLow) return 'warn';
  return 'ok';
}

export class RingBuffer {
  constructor(capacity) {
    this.capacity = capacity;
    this.times = new Float64Array(capacity);
    this.values = new Float64Array(capacity);
    this.count = 0;
    this.head = 0;
  }
  push(t, v) {
    this.times[this.head] = t;
    this.values[this.head] = v;
    this.head = (this.head + 1) % this.capacity;
    if (this.count < this.capacity) this.count++;
  }
  toArrays() {
    const t = new Array(this.count);
    const v = new Array(this.count);
    const start = (this.head - this.count + this.capacity) % this.capacity;
    for (let i = 0; i < this.count; i++) {
      const idx = (start + i) % this.capacity;
      t[i] = this.times[idx];
      v[i] = Number(this.values[idx].toFixed(4));
    }
    return { t, v };
  }
}
