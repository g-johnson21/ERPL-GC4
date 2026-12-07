/**
 * fault-drill-harness.js — shared wiring for the fault drills (docs/crio/fault-drills.md).
 *
 * Not a test file. It builds what e2e.test.js builds (the real Python controller,
 * the real plant server, the real RemoteStandController), for either stand, with:
 *
 *   - a short link-loss policy and any extra timeline sequences written into a COPY
 *     of the stand config (the files under config/ are never touched);
 *   - a PlantMonitor that watches what the SIMULATED HARDWARE did: every valve
 *     move the plant applied, every output image the controller sent it, and a 4 ms
 *     sample of the coils. The drills' pass conditions are about that, not about
 *     what GC or the controller report;
 *   - the failure injections the drills need (stop GC's heartbeat, kill GC without
 *     its shutdown path, kill the controller, cut the plant link, restart the controller);
 *   - one ordered cleanup that leaves no python or node process and no files behind.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

import { ConfigStore } from '../config-store.js';
import { PlantServer } from './plant-server.js';
import { RemoteStandController } from './remote-stand.js';
import { findPython, startLocalController } from './local-controller.js';

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const python = findPython();
export const SKIP_PYTHON = python ? false : 'Python 3.8+ is not on PATH';

// One exit hook for every controller a drill starts (a listener per controller trips MaxListeners).
const liveControllers = new Set();
process.once('exit', () => { for (const k of liveControllers) { try { k(); } catch { /* gone */ } } });

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export async function until(cond, ms = 5000, step = 10) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (cond()) return true; await sleep(step); }
  return cond();
}

/**
 * Per stand: its config file, the regulators, and the valves a drill energizes.
 * `hold` valves are solenoids or pneumatic valves that are safe to energize on an
 * unpressurized stand (no pressure source behind them), so energizing them cannot
 * itself drive the plant to an ABORT threshold; `hold` is also where the "valves
 * energized" condition of the drills comes from. Vents are normally open, so
 * commanding them closed energizes them.
 */
export const STANDS = {
  draco: {
    file: 'stand.json',
    regs: ['bb-ox', 'bb-fuel'],
    regValves: ['SV-LOXBB', 'SV-FBB'],
    hold: ['SV-FPURGE', 'SV-LOXPURGE', 'SV-MBV', 'SV-LOXV', 'SV-FV'],   // the last two are vents, held CLOSED (energized)
    hotfire: 'seq-hotfire',
    runValves: ['SV-FPURGE', 'SV-LOXPURGE'],
    tankSensor: 'PT4',
    ventValve: 'SV-LOXV',
  },
  moe: {
    file: 'moe.json',
    regs: ['bb-ox', 'bb-fuel'],
    regValves: ['LOX-PRESS', 'FUEL-PRESS'],
    hold: ['FUEL-FILL', 'GN2-QD-CTRL', 'LOX-QD-CTRL', 'GND-PNEU-VENT', 'LOX-VENT', 'FUEL-VENT'],
    hotfire: 'seq-hotfire',
    runValves: ['FUEL-FILL', 'GN2-QD-CTRL'],
    tankSensor: 'LOX-TANK-PT',
    ventValve: 'LOX-VENT',
  },
};

/**
 * Two short timeline sequences added to the config copy, so a drill can have "a sequence
 * running" without waiting a minute:
 *   seq-drill-run   ends by itself `endAt` s in: opens two valves, starts both regulators,
 *                   then at the end stops the regulators and closes the valves
 *   seq-drill-long  the same start, but its end is 300 s away: it cannot finish in a drill
 */
export function drillSequences(profile, { endAt = 5 } = {}) {
  const [a, b] = profile.runValves;
  const reg = (id, t) => ({ t, action: 'bangbang', target: id, enabled: true, setpoint: 800, deadband: 10, maxOpenMs: 300, minIntervalMs: 100 });
  const steps = (end) => [
    { t: 0, action: 'log', message: 'drill sequence start' },
    { t: 0.2, action: 'valve', target: a, state: 'open' },
    { t: 0.4, action: 'valve', target: b, state: 'open' },
    reg(profile.regs[0], 0.6),
    reg(profile.regs[1], 0.6),
    { t: end - 0.4, action: 'bangbang', target: '*', enabled: false },
    { t: end - 0.2, action: 'valve', target: a, state: 'closed' },
    { t: end - 0.2, action: 'valve', target: b, state: 'closed' },
    { t: end, action: 'log', message: 'drill sequence done' },
  ];
  // A gated step: valve b may only open once the tank PT reads >= 0 (a dead transducer never satisfies it,
  // SCRIPTING 'A sensor with no valid reading never satisfies a comparison'), and failing aborts.
  const gate = [
    { t: 0, action: 'log', message: 'drill gate sequence start' },
    { t: 0.2, action: 'valve', target: a, state: 'open' },
    { t: 1.0, action: 'valve', target: b, state: 'open', gate: { conditions: [{ sensor: profile.tankSensor, op: '>=', value: 0 }], timeout: 1.5, onFail: 'abort' } },
    { t: 1.6, action: 'valve', target: a, state: 'closed' },
    { t: 1.8, action: 'valve', target: b, state: 'closed' },
    { t: 2.0, action: 'log', message: 'drill gate sequence done' },
  ];
  const base = { style: 'normal', requiresArm: true, confirm: false, hidden: true, abortConditions: [], timeMode: 'absolute' };
  return [
    { ...base, id: 'seq-drill-run', name: 'Drill run', abbrev: 'DRILL', duration: endAt, steps: steps(endAt) },
    { ...base, id: 'seq-drill-gate', name: 'Drill gate', abbrev: 'GATE', duration: 2, steps: gate },
    { ...base, id: 'seq-drill-long', name: 'Drill long', abbrev: 'LONG', duration: 300, steps: steps(300) },
  ];
}

/** The state a valve's coil takes with no power (open if normally open). */
export const restState = (v) => (v.normallyOpen ? 'open' : 'closed');
/** The state that ENERGIZES the coil. */
export const energizedState = (v) => (v.normallyOpen ? 'closed' : 'open');

/**
 * Watches the plant. Everything here is the simulated hardware's view:
 *   events      every driver.setValve the plant made, { t, id, state, arm }
 *   images      every output image the controller sent, { t, arm, energized: [ids] }
 *   violations  an instant at which a coil was energized (or an image asked for it)
 *               while the ARM relay was open
 * `t` is performance.now() in ms.
 */
export class PlantMonitor {
  constructor(plant, cfg) {
    this.plant = plant;
    this.cfg = cfg;
    this.valves = new Map(cfg.valves.map((v) => [v.id, v]));
    this.events = [];
    this.images = [];
    this.violations = [];
    this.samples = 0;
    this.timer = null;
    this.paused = false;
  }

  start() {
    const plant = this.plant;
    const driver = plant.driver;
    const setValve = driver.setValve.bind(driver);
    driver.setValve = (valve, state) => {
      this.events.push({ t: performance.now(), id: valve.id, state, arm: plant.arm });
      return setValve(valve, state);
    };
    const applyValves = plant.applyValves.bind(plant);
    plant.applyValves = (image, arm) => {
      const relay = typeof arm === 'boolean' ? arm : plant.arm;
      if (image && typeof image === 'object') {
        const energized = Object.entries(image)
          .filter(([id, s]) => this.valves.has(id) && s === energizedState(this.valves.get(id)))
          .map(([id]) => id);
        this.images.push({ t: performance.now(), arm: relay, energized });
        // The plant itself substitutes the de-energized state when the relay is open, so a
        // coil cannot be driven here; this catches the CONTROLLER asking for power it cannot have.
        // (The plant's own safeAll() images are not the controller's and are never in violation.)
        if (!relay && energized.length && this.paused === false && plant.client) {
          this.violations.push({ t: performance.now(), kind: 'image', ids: energized });
        }
      }
      return applyValves(image, arm);
    };
    this.timer = setInterval(() => this.sample(), 4);
    this.timer.unref?.();
  }

  sample() {
    this.samples++;
    const plant = this.plant;
    if (plant.arm) return;
    for (const v of this.valves.values()) {
      const commanded = plant.driver.commanded?.get(v.id);
      if (commanded !== undefined && commanded === energizedState(v)) {
        this.violations.push({ t: performance.now(), kind: 'coil', ids: [v.id] });
      }
    }
  }

  stop() { clearInterval(this.timer); this.timer = null; }

  /** The valve moves the plant applied to `ids` after time `t0`. */
  movesAfter(t0, ids) {
    const set = new Set(ids);
    return this.events.filter((e) => e.t > t0 && set.has(e.id));
  }

  /** The last state the plant applied to a valve (undefined if never). */
  lastApplied(id) {
    for (let i = this.events.length - 1; i >= 0; i--) if (this.events[i].id === id) return this.events[i];
    return undefined;
  }

  /** The coils that are energized right now, as the plant sees them. */
  energizedNow() {
    const out = [];
    for (const v of this.valves.values()) {
      const commanded = this.plant.driver.commanded?.get(v.id);
      if (this.plant.arm && commanded === energizedState(v)) out.push(v.id);
    }
    return out;
  }
}

/**
 * Problems with the plant's final state, empty when it is safe.
 *   mode 'safe'      every valve at its safeState
 *   mode 'rest'      every valve at its de-energized position (what disarming does)
 *   expectDisarmed   the ARM relay is open and no coil is energized
 */
export function plantProblems(plant, cfg, { mode = 'safe', expectDisarmed = true, ignore = [] } = {}) {
  const problems = [];
  for (const v of cfg.valves) {
    if (ignore.includes(v.id)) continue;
    const physical = plant.driver.valveState.get(v.id);
    const want = mode === 'rest' ? restState(v) : v.safeState;
    if (physical !== want) problems.push(`${v.id} is ${physical}, wanted ${want} (${mode})`);
    if (expectDisarmed) {
      const commanded = plant.driver.commanded?.get(v.id);
      if (commanded !== undefined && commanded === energizedState(v)) problems.push(`${v.id} coil is still energized`);
    }
  }
  if (expectDisarmed && plant.arm) problems.push('the plant ARM relay is still closed');
  return problems;
}

/**
 * What the plant should look like once the abort sequence has finished, while still ARMED:
 *   named    valves the abort sequence moves: the state of its LAST step on each
 *   others   every other valve: its `abortState` (the strict reading of "every valve at its abortState")
 * Returns { named: {id: state}, others: {id: state}, sequence }.
 */
export function abortExpectation(cfg) {
  const seq = cfg.autosequences.find((s) => s.id === cfg.safety.abortSequenceId);
  const named = {};
  for (const step of [...(seq?.steps ?? [])].sort((x, y) => x.t - y.t)) {
    if (step.action === 'valve') named[step.target] = step.state;
  }
  const others = {};
  for (const v of cfg.valves) if (!(v.id in named)) others[v.id] = v.abortState ?? v.safeState;
  return { named, others, sequence: seq };
}

/** Plant valves that are not where the abort sequence left them (`named`), or not at abortState (`others`). */
export function abortProblems(plant, cfg, which = 'named') {
  const exp = abortExpectation(cfg)[which];
  return Object.entries(exp)
    .filter(([id, want]) => plant.driver.valveState.get(id) !== want)
    .map(([id, want]) => `${id} is ${plant.driver.valveState.get(id)}, wanted ${want}`);
}

/**
 * Build one drill stack.
 *
 * @param t                the test context (cleanup is registered on it)
 * @param {object} o
 * @param {'draco'|'moe'} o.stand
 * @param {object} [o.linkLoss]       overrides for safety.linkLoss in the stand config copy
 * @param {object[]} [o.sequences]    extra autosequences to add to the copy
 * @param {(raw: object) => void} [o.mutate]  edit the config copy before anything reads it
 * @param {string[]} [o.controllerArgs]  (reserved) none are passed today
 */
export async function startDrillStack(t, { stand: standName = 'draco', linkLoss, sequences = [], mutate, plantRate = 100 } = {}) {
  const profile = STANDS[standName];
  assert.ok(profile, `unknown stand ${standName}`);
  const realLog = console.log;
  console.log = () => {};

  const recDir = fs.mkdtempSync(path.join(os.tmpdir(), `gc-drill-${standName}-`));
  const cfgPath = path.join(recDir, profile.file);
  const raw = JSON.parse(fs.readFileSync(path.join(root, 'config', profile.file), 'utf8'));
  raw.safety = { ...(raw.safety || {}) };
  if (linkLoss) raw.safety.linkLoss = { ...(raw.safety.linkLoss || {}), ...linkLoss };
  for (const s of sequences) raw.autosequences.push(s);
  if (mutate) mutate(raw);
  fs.writeFileSync(cfgPath, JSON.stringify(raw, null, 2));
  const configStore = new ConfigStore(cfgPath);
  const cfg = configStore.get();
  const logDir = path.join(recDir, 'blackbox');

  const cleanups = [];
  const events = [];   // controller stderr, for diagnosing a failed drill
  t.after(async () => {
    for (const fn of cleanups.reverse()) { try { await fn(); } catch { /* keep going */ } }
    console.log = realLog;
  });

  const plant = new PlantServer({ config: cfg, rateHz: plantRate });
  const plantPort = await plant.start();
  cleanups.push(() => plant.close());
  const mon = new PlantMonitor(plant, cfg);
  mon.start();
  cleanups.push(() => mon.stop());

  const launch = (port = 0) => startLocalController({
    root, node: 'gse', scanHz: 100, telemetryHz: 50, plant: `127.0.0.1:${plantPort}`,
    standName: cfg.meta.standName, logDir, port, onLine: (l) => events.push(l),
  });
  const ctl = { local: await launch() };
  liveControllers.add(ctl.local.kill);
  cleanups.push(async () => { await ctl.local.stop(); });
  const firstPort = ctl.local.port;

  const rc = new RemoteStandController(
    configStore,
    [{ id: 'gse', kind: 'crio', host: ctl.local.host, port: ctl.local.port }],
    recDir,
    { driverName: 'crio-sim', root },
  );
  await rc.start();
  cleanups.push(() => rc.shutdown());
  cleanups.unshift(() => fs.rmSync(recDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  assert.ok(await until(() => rc.snapshot().driver.devices[0].sync === 'in-sync' && !rc.nodes[0].syncing, 10000), 'the configuration never synced');

  // GC's heartbeat can be cut without closing the socket: how an unplugged cable looks to the controller.
  const link = rc.nodes[0].link;
  const hb = { cut: false, lastSentAt: performance.now() };
  const send = link.send.bind(link);
  link.send = (msg, force) => {
    if (msg && msg.op === 'hb') {
      if (hb.cut) return false;
      hb.lastSentAt = performance.now();
    }
    return send(msg, force);
  };

  const closeLink = link.close.bind(link);
  const closed = { at: null };
  link.close = () => { closed.at ??= performance.now(); return closeLink(); };

  const h = {
    stand: rc, cfg, plant, mon, profile, recDir, logDir, hb, link, standName, controllerLog: events, closed,
    get local() { return ctl.local; },
    snap: () => rc.snapshot(),

    /** Stop GC's heartbeat; the socket stays open and telemetry keeps arriving. */
    cutHeartbeat() { hb.cut = true; return performance.now(); },
    resumeHeartbeat() { hb.cut = false; },

    /**
     * GC killed outright: no safeAll, no disarm, no shutdown path. The link's socket is destroyed
     * and the RemoteStandController stops (its own loop and timers) without calling shutdown().
     */
    killGcHard() {
      rc.clock?.stop();
      link.close();
      return performance.now();
    },

    /** The controller process dies with no chance to run anything (taskkill /F, SIGKILL). */
    async killController() {
      const local = ctl.local;
      const exited = new Promise((resolve) => (local.child.exitCode !== null || local.child.signalCode !== null ? resolve() : local.child.once('exit', resolve)));
      const at = performance.now();
      local.kill();
      await exited;
      return at;
    },

    /** A new controller process on the same port, so GC's link reconnects to it. */
    async restartController() {
      const local = await launch(firstPort);
      liveControllers.add(local.kill);
      ctl.local = local;
      return local;
    },

    /** Destroy the controller's socket at the plant: the plant-side link goes down. */
    cutPlantLink() {
      assert.ok(plant.client, 'no controller attached to the plant');
      const at = performance.now();
      plant.client.destroy();
      return at;
    },

    /** Command every `hold` valve of the stand to its energized state, returning what took. */
    async energizeHold(source = 'operator') {
      const done = [];
      for (const id of profile.hold) {
        const v = cfg.valves.find((x) => x.id === id);
        const res = await rc.commandValve(id, energizedState(v), { source });
        assert.equal(res.ok, true, `${id}: ${res.error}`);
        done.push(id);
      }
      return done;
    },

    async arm() {
      const res = await rc.setArmed(true, 'operator');
      assert.equal(res.ok, true, res.error);
      assert.ok(await until(() => rc.snapshot().armed && plant.arm), 'never armed');
    },

    /** Enable both regulators and wait until the plant sees their valves move at least once. */
    async startRegulators() {
      for (const id of profile.regs) {
        const res = await rc.bangbang.set(id, { enabled: true }, 'operator');
        assert.equal(res.ok, true, `${id}: ${res.error}`);
      }
      assert.ok(await until(() => profile.regs.every((id) => rc.snapshot().controllers[id]?.enabled), 3000), 'regulators never reported enabled');
      assert.ok(await until(() => profile.regValves.some((id) => mon.lastApplied(id)?.state === 'open'), 5000),
        'no regulator ever opened its valve in the plant');
    },

    /** Who the stand reports as stopped. */
    regsOff: () => profile.regs.every((id) => rc.snapshot().controllers[id]?.enabled === false),
  };
  return h;
}

/** Fail with the controller's own output attached, so a drill that breaks says why. */
export function dumpLog(h, n = 40) {
  return `\n--- controller stderr (last ${n}) ---\n${h.controllerLog.slice(-n).join('\n')}\n--- GC events ---\n${
    h.stand.events.slice(-n).map((e) => `[${e.level}] ${e.message} (${e.source})`).join('\n')}`;
}
