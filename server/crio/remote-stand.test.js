/**
 * Tests for RemoteStandController, with fake nodes in place of controllers.
 *
 *   node --test server/crio/remote-stand.test.js
 *
 * No sockets: a FakeLink has the surface of CrioLink (ready, request, events)
 * and records every request, so routing, merging and capability gating can be
 * checked without a controller. The end-to-end test drives the real thing.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter, once } from 'node:events';
import { fileURLToPath } from 'node:url';

import { RemoteStandController } from './remote-stand.js';
import { StandController } from '../state.js';
import { ConfigStore } from '../config-store.js';
import { SimulatorDriver } from '../hal/simulator.js';
import { RequestError } from './link.js';

// Console noise from log() is expected; keep the test output readable.
const realLog = console.log;
test.before(() => { console.log = () => {}; });
test.after(() => { console.log = realLog; });

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

class FakeLink extends EventEmitter {
  constructor(id, caps = ['valves', 'arm', 'sim']) {
    super();
    this.id = id;
    this.caps = caps;
    this.ready = false;
    this.hello = null;
    this.lastRxAt = 0;
    this.waitingSince = null;
    this.lostReason = null;
    this.requests = [];
    this.handler = null;     // (op, args, opts) => reply | throws
  }
  start() { this.up(); }
  close() { this.ready = false; }
  up() {
    this.ready = true;
    this.hello = { controller: 'fake', node: this.id, caps: this.caps };
    this.lastRxAt = Date.now();
    this.emit('ready', this.hello);
  }
  down(reason = 'cable out') {
    this.ready = false;
    this.hello = null;
    this.lostReason = reason;
    this.emit('down', reason, true);
  }
  async request(op, args, opts) {
    if (!this.ready) throw new RequestError(`${this.id} is not connected`, 'ENOTREADY');
    this.requests.push({ op, args, opts });
    if (this.handler) return this.handler(op, args, opts);
    return { re: 1, ok: true };
  }
}

function makeConfig(over = {}) {
  return {
    meta: { standName: 'T', configVersion: '1' },
    safety: { requireArmToActuate: true },
    telemetry: { sampleRateHz: 50, streamRateHz: 50, historySeconds: 10 },
    recording: {
      directory: 'rec', filenamePattern: '{stand}_{name}.csv', defaultTestName: 't', rateHz: 50,
      includeValveStates: true, includeSetpoints: false, flushIntervalMs: 50, derived: [],
    },
    valves: [
      { id: 'V1', name: 'Valve One', channel: 1, safeState: 'closed', requiresArm: true },
      { id: 'V2', name: 'Valve Two', channel: 2, safeState: 'open', requiresArm: false },
    ],
    sensors: [
      { id: 'P1', name: 'Press One', units: 'psi', decimals: 1, warnHigh: 100 },
      { id: 'P2', name: 'Press Two', units: 'psi', decimals: 1 },
    ],
    bangbang: [{ id: 'bb-1', side: 'L', setpoint: 400, deadband: 10 }],
    autosequences: [],
    ...over,
  };
}

function fakeStore(config) {
  const store = new EventEmitter();
  store.get = () => config;
  store.valve = (id) => config.valves.find((v) => v.id === id);
  store.sensor = (id) => config.sensors.find((s) => s.id === id);
  return store;
}

/** A frame the way the controller sends it. `t` is its monotonic clock, `time` the wall clock. */
function frame(over = {}) {
  return {
    ev: 'telemetry', seq: 1, t: 500.0, time: 1_700_000_000.0,
    scan: { hz: 100, periodMs: 10, jitterMs: 0.2, jitterMaxMs: 0.9, maxMs: 1.1, overruns: 0 },
    armed: false, abort: { active: false, reason: null },
    readings: { P1: 12.5, P2: 7 }, invalid: {},
    valves: {
      V1: { state: 'closed', owner: null, at: 490.0, src: 'init' },
      V2: { state: 'open', owner: null, at: 490.0, src: 'init' },
    },
    link: { hbAgeMs: 100, droppedFrames: 0 },
    ...over,
  };
}

async function make(over = {}, nodeCaps) {
  const config = makeConfig(over);
  const link = new FakeLink('gse', nodeCaps);
  const stand = new RemoteStandController(fakeStore(config), [{ id: 'gse', host: 'h', port: 1, link }], os.tmpdir(), { station: 'lap' });
  await stand.start();
  stand.clock?.stop();
  return { stand, link, config };
}

// ------------------------------------------------------------- shape ----

test('snapshot() has every field StandController.snapshot() has, in the same shape', async () => {
  const config = new ConfigStore(path.join(root, 'config', 'stand.json'));
  const driver = new SimulatorDriver({});
  await driver.init(config.get());
  const real = new StandController(config, driver, os.tmpdir());
  const realSnap = real.snapshot();

  const link = new FakeLink('gse');
  const stand = new RemoteStandController(config, [{ id: 'gse', host: 'h', port: 1, link }], os.tmpdir());
  await stand.start();
  stand.clock.stop();
  const snap = stand.snapshot();

  for (const key of Object.keys(realSnap)) assert.ok(key in snap, `snapshot is missing "${key}"`);
  assert.deepEqual(Object.keys(snap).filter((k) => !(k in realSnap)), ['nodes']);

  assert.deepEqual(Object.keys(snap.valves), Object.keys(realSnap.valves));
  assert.deepEqual(Object.keys(snap.sensors), Object.keys(realSnap.sensors));
  for (const [id, v] of Object.entries(snap.valves)) {
    for (const k of ['state', 'at', 'source']) assert.ok(k in v, `valve ${id} lacks ${k}`);
  }
  assert.deepEqual(Object.keys(snap.controllers), Object.keys(realSnap.controllers));
  for (const id of Object.keys(realSnap.controllers)) {
    assert.deepEqual(Object.keys(snap.controllers[id]).sort(), Object.keys(realSnap.controllers[id]).sort());
    assert.equal(snap.controllers[id].enabled, false);
    assert.equal(snap.controllers[id].setpoint, realSnap.controllers[id].setpoint);
  }
  for (const k of ['sequence', 'pressStep', 'goxPurge', 'recording', 'alerts', 'abort']) {
    assert.deepEqual(Object.keys(snap[k]).sort(), Object.keys(realSnap[k]).sort(), `shape of ${k}`);
  }
  assert.equal(snap.gn2Press.available, false);
  assert.equal(snap.pressStep.available, false);
  assert.equal(snap.goxPurge.available, false);
  assert.equal(snap.sequence.running, false);
  assert.deepEqual(snap.tankLevelTares, {});
  // The header's device list is what the link chips are drawn from.
  assert.ok(Array.isArray(snap.driver.devices));
  for (const k of Object.keys(realSnap.driver.devices[0])) assert.ok(k in snap.driver.devices[0], `device lacks ${k}`);
  for (const id of Object.keys(realSnap.valves)) assert.equal(snap.valves[id].state, config.valve(id).safeState);
  // JSON-safe, since it goes straight to the browsers.
  assert.doesNotThrow(() => JSON.stringify(snap));
  await stand.shutdown();
});

// ----------------------------------------------------------- telemetry ----

test('telemetry readings and valve states reach the snapshot; `at` is on GC\'s clock', async () => {
  const { stand, link } = await make();
  link.emit('state', frame({ seq: 0 }));
  link.emit('telemetry', frame({
    seq: 5,
    readings: { P1: 120, P2: 7 },
    valves: {
      V1: { state: 'open', owner: null, at: 499.0, src: 'operator@lap' },
      V2: { state: 'open', owner: null, at: 490.0, src: 'init' },
    },
  }));
  const snap = stand.snapshot();
  assert.equal(snap.sensors.P1.v, 120);
  assert.equal(snap.sensors.P1.status, 'warn');          // the config's own thresholds still apply
  assert.equal(snap.valves.V1.state, 'open');
  assert.equal(snap.valves.V1.source, 'operator@lap');
  // frame.time is 1 s after the valve moved (t 500 vs at 499).
  assert.equal(snap.valves.V1.at, Math.round((1_700_000_000.0 - 1.0) * 1000));
});

test('a reading missing from a frame is blank with the controller\'s reason, not held', async () => {
  const { stand, link } = await make();
  link.emit('telemetry', frame());
  assert.equal(stand.snapshot().sensors.P2.v, 7);
  link.emit('telemetry', frame({ seq: 2, readings: { P1: 12.5 }, invalid: { P2: 'open circuit' } }));
  const p2 = stand.snapshot().sensors.P2;
  assert.equal(p2.v, null);
  assert.equal(p2.status, 'stale');
  assert.equal(p2.daq, 'open circuit');
});

test('losing a node blanks its sensors rather than leaving frozen numbers', async () => {
  const { stand, link } = await make();
  link.emit('telemetry', frame());
  link.down();
  const snap = stand.snapshot();
  assert.equal(snap.sensors.P1.v, null);
  assert.equal(snap.sensors.P1.daq, 'disconnected');
  assert.equal(snap.driver.devices[0].connected, false);
  assert.equal(snap.driver.connected, false);
  assert.equal(snap.driver.devices[0].lostReason, 'cable out');
});

test('armed and abort mirror the node, and the device carries scan rate and jitter for the header chip', async () => {
  const { stand, link } = await make();
  link.emit('telemetry', frame({ armed: true }));
  let snap = stand.snapshot();
  assert.equal(snap.armed, true);
  assert.ok(snap.armedAt > 0);
  const dev = snap.driver.devices[0];
  assert.equal(dev.key, 'crio');
  assert.equal(dev.node, 'gse');
  assert.equal(dev.connected, true);
  assert.equal(dev.scan.hz, 100);
  assert.equal(dev.scan.jitterMs, 0.2);
  link.emit('telemetry', frame({ seq: 2, armed: false, abort: { active: true, reason: 'test' } }));
  snap = stand.snapshot();
  assert.equal(snap.armed, false);
  assert.deepEqual([snap.abort.active, snap.abort.reason], [true, 'test']);
});

test('controller log events go into the event log under the controller\'s own source', async () => {
  const { stand, link } = await make();
  const seen = [];
  stand.on('event', (e) => seen.push(e));
  link.emit('log', { ev: 'log', level: 'command', message: 'V1 -> OPEN', src: 'operator@lap' });
  assert.deepEqual([seen.at(-1).level, seen.at(-1).message, seen.at(-1).source], ['command', 'V1 -> OPEN', 'operator@lap']);
  assert.equal(stand.events.at(-1).message, 'V1 -> OPEN');
});

// ------------------------------------------------------------ commands ----

test('commandValve asks the owning node, folds the reply\'s state in, and returns the true state', async () => {
  const { stand, link } = await make();
  link.handler = (op, args) => ({
    re: 1, ok: true,
    state: frame({ ev: 'state', valves: { V1: { state: args.state, owner: null, at: 501, src: 'operator@lap' }, V2: { state: 'open', owner: null, at: 490, src: 'init' } } }),
  });
  const res = await stand.commandValve('V1', 'open', { source: 'operator' });
  assert.equal(res.ok, true);
  assert.equal(res.state, 'open');
  assert.deepEqual(link.requests[0], { op: 'valve.set', args: { valve: 'V1', state: 'open' }, opts: { src: 'operator@lap' } });
  assert.equal(stand.snapshot().valves.V1.state, 'open');
});

test('a refusal from the node is passed through unchanged and nothing is predicted', async () => {
  const { stand, link } = await make();
  link.emit('telemetry', frame());
  link.handler = () => ({ re: 1, ok: false, error: 'V1 requires the stand to be ARMED' });
  const res = await stand.commandValve('V1', 'open');
  assert.deepEqual(res, { ok: false, error: 'V1 requires the stand to be ARMED' });
  assert.equal(stand.snapshot().valves.V1.state, 'closed');
});

test('a command that gets no reply reports an unknown outcome', async () => {
  const { stand, link } = await make();
  link.handler = () => { throw new RequestError('no reply from gse to valve.set within 2000 ms', 'ETIMEDOUT'); };
  const res = await stand.commandValve('V1', 'open');
  assert.equal(res.ok, false);
  assert.equal(res.unknown, true);
  assert.match(res.error, /outcome unknown/);
});

test('bad input and an unreachable node are refused without a request', async () => {
  const { stand, link } = await make();
  assert.match((await stand.commandValve('NOPE', 'open')).error, /Unknown valve/);
  assert.match((await stand.commandValve('V1', 'ajar')).error, /open.*closed/);
  link.down();
  assert.match((await stand.commandValve('V1', 'open')).error, /not connected/);
  assert.equal(link.requests.length, 0);
});

test('toggleValve flips from the state the node last reported', async () => {
  const { stand, link } = await make();
  link.emit('telemetry', frame());
  await stand.toggleValve('V2');
  assert.deepEqual(link.requests.at(-1).args, { valve: 'V2', state: 'closed' });
});

test('safeAll reaches the node and says so in the log when it cannot', async () => {
  const { stand, link } = await make();
  await stand.safeAll('operator');
  assert.equal(link.requests.at(-1).op, 'safe_all');
  link.down();
  const seen = [];
  stand.on('event', (e) => seen.push(e));
  const failures = await stand.safeAll('operator');
  assert.equal(failures.length, 1);
  assert.ok(seen.some((e) => e.level === 'error' && /SAFE ALL not delivered/.test(e.message)));
});

test('ARM is sent as a request and the state comes back from the node', async () => {
  const { stand, link } = await make();
  link.handler = (op, args) => ({ re: 1, ok: true, state: frame({ ev: 'state', armed: args.armed }) });
  const res = await stand.setArmed(true, 'operator');
  assert.deepEqual([res.ok, res.armed], [true, true]);
  assert.equal(stand.armed, true);
  assert.equal((await stand.setArmed(false)).armed, false);
});

test('simCommand toggles a hand valve from the node\'s own sim block', async () => {
  const { stand, link } = await make();
  link.emit('telemetry', frame({ sim: { manual: { B2: { name: 'Drain', state: 'closed' } }, regulators: {} } }));
  assert.ok(stand.snapshot().sim.manual.B2);
  link.handler = () => ({ re: 1, ok: true, name: 'Drain', state: 'open' });
  const res = await stand.simCommand({ id: 'B2', toggle: true });
  assert.equal(res.ok, true);
  assert.deepEqual(link.requests.at(-1).args, { id: 'B2', state: 'open' });
});

// -------------------------------------------- later-phase features, inert ----

test('features the controller does not have yet say so instead of crashing or pretending', async () => {
  const { stand } = await make();
  const results = {
    abort: await stand.abort('x'),
    clearAbort: await stand.clearAbort(),
    tare: await stand.tare({ kind: 'pressure' }),
    tankTare: await stand.tareTankLevels({}),
    bangbang: await stand.bangbang.set('bb-1', { enabled: true }),
    seqStart: await stand.sequencer.start('seq-1'),
    seqStop: await stand.sequencer.stop('x'),
    panda: await stand.sequencer.sendToPanda('seq-1'),
    pressStart: await stand.pressStep.start({ target: 100 }),
    pressVent: await stand.pressStep.vent('op'),
    gn2: await stand.gn2Press.set({ enabled: true }),
    gox: await stand.goxPurge.set({ enable: true }),
  };
  for (const [name, r] of Object.entries(results)) {
    assert.equal(r.ok, false, name);
    assert.match(r.error, /not available on the cRIO driver yet/, name);
  }
  assert.equal(stand.sequencer.running, false);
  assert.equal(stand.bangbang.ownedValves().size, 0);
});

test('controls are gated by the node\'s caps', async () => {
  const noArm = await make({}, ['valves']);
  assert.match((await noArm.stand.setArmed(true)).error, /not available/);
  assert.equal(noArm.link.requests.length, 0);

  const noValves = await make({}, ['arm']);
  assert.match((await noValves.stand.commandValve('V1', 'open')).error, /not available/);
  assert.match((await noValves.stand.simCommand({ id: 'B2', state: 'open' })).error, /no simulator controls/);
});

test('a PT alert mute is the station\'s own and works without a node', async () => {
  const { stand, link } = await make();
  link.down();
  assert.deepEqual(stand.setAlertsMuted(true, 'op'), { ok: true, muted: true });
  assert.equal(stand.snapshot().alerts.muted, true);
});

// ------------------------------------------------------- two fake nodes ----

async function makeTwo() {
  const config = makeConfig({
    valves: [
      { id: 'G1', name: 'GSE one', channel: 1, safeState: 'closed', requiresArm: true },
      { id: 'G2', name: 'GSE two', channel: 2, safeState: 'open', requiresArm: false },
      { id: 'X1', name: 'Vehicle one', channel: 1, safeState: 'closed', requiresArm: true, node: 'vehicle' },
    ],
    sensors: [
      { id: 'GP1', name: 'GSE press', units: 'psi', decimals: 1 },
      { id: 'XP1', name: 'Vehicle press', units: 'psi', decimals: 1 },
      { id: 'XP2', name: 'Vehicle press 2', units: 'psi', decimals: 1 },
    ],
    bangbang: [],
  });
  const gse = new FakeLink('gse');
  const veh = new FakeLink('vehicle', ['valves', 'arm']);
  const stand = new RemoteStandController(fakeStore(config), [
    { id: 'gse', host: 'a', port: 1, link: gse, valves: ['G1', 'G2'], sensors: ['GP1'] },
    { id: 'vehicle', host: 'b', port: 2, link: veh, sensors: ['XP1', 'XP2'] },
  ], os.tmpdir(), { station: 'lap' });
  await stand.start();
  stand.clock.stop();
  return { stand, gse, veh, config };
}

test('with two nodes, a command goes only to the node that owns the valve', async () => {
  const { stand, gse, veh } = await makeTwo();
  await stand.commandValve('G1', 'open');
  await stand.commandValve('X1', 'open');
  assert.deepEqual(gse.requests.map((r) => [r.op, r.args.valve]), [['valve.set', 'G1']]);
  assert.deepEqual(veh.requests.map((r) => [r.op, r.args.valve]), [['valve.set', 'X1']]);
});

test('ARM, DISARM and SAFE ALL go to every node; ARM is all or none', async () => {
  const { stand, gse, veh } = await makeTwo();
  await stand.safeAll('op');
  assert.deepEqual([gse.requests.at(-1).op, veh.requests.at(-1).op], ['safe_all', 'safe_all']);

  gse.requests.length = 0; veh.requests.length = 0;
  await stand.setArmed(true, 'op');
  assert.deepEqual([gse.requests[0].op, veh.requests[0].op], ['arm', 'arm']);
  assert.equal(gse.requests[0].args.armed, true);

  // The vehicle refuses: the GSE must not be left armed alone.
  gse.requests.length = 0; veh.requests.length = 0;
  veh.handler = () => ({ re: 1, ok: false, error: 'key switch off' });
  const res = await stand.setArmed(true, 'op');
  assert.equal(res.ok, false);
  assert.match(res.error, /key switch off/);
  assert.deepEqual(gse.requests.map((r) => r.args.armed), [true, false]);

  // And one that is not connected blocks ARM before anything is sent.
  gse.requests.length = 0;
  veh.handler = null;
  veh.down();
  assert.match((await stand.setArmed(true, 'op')).error, /not connected/);
  assert.equal(gse.requests.length, 0);
});

test('telemetry from two nodes is merged into one snapshot with one device chip each', async () => {
  const { stand, gse, veh } = await makeTwo();
  gse.emit('telemetry', frame({
    readings: { GP1: 11 },
    valves: { G1: { state: 'open', owner: null, at: 490, src: 'op' }, G2: { state: 'open', owner: null, at: 490, src: 'init' } },
  }));
  veh.emit('telemetry', frame({
    readings: { XP1: 22 }, invalid: { XP2: 'open circuit' }, armed: true,
    valves: { X1: { state: 'open', owner: null, at: 490, src: 'op' } },
  }));
  const snap = stand.snapshot();
  assert.deepEqual([snap.sensors.GP1.v, snap.sensors.XP1.v, snap.sensors.XP2.v], [11, 22, null]);
  assert.equal(snap.sensors.XP2.daq, 'open circuit');
  assert.deepEqual([snap.valves.G1.state, snap.valves.X1.state], ['open', 'open']);
  assert.equal(snap.armed, true, 'any armed node means the stand is live');
  assert.deepEqual(snap.driver.devices.map((d) => [d.key, d.node]), [['crio:gse', 'gse'], ['crio:vehicle', 'vehicle']]);
  assert.deepEqual(snap.nodes.map((n) => [n.id, n.caps.length]), [['gse', 3], ['vehicle', 2]]);

  // A frame from one node never touches the other's channels.
  gse.emit('telemetry', frame({ seq: 9, readings: { GP1: 12 }, valves: { G1: { state: 'closed', owner: null, at: 491, src: 'op' } } }));
  assert.equal(stand.snapshot().sensors.XP1.v, 22);
  assert.equal(stand.snapshot().valves.X1.state, 'open');

  veh.down();
  const after = stand.snapshot();
  assert.equal(after.sensors.XP1.v, null);
  assert.equal(after.sensors.GP1.v, 12);
  assert.equal(after.driver.devices[0].connected, true);
  assert.equal(after.driver.devices[1].connected, false);
});

test('a valve or sensor with no owner is refused when there is more than one node', async () => {
  const config = makeConfig();
  const links = [new FakeLink('a'), new FakeLink('b')];
  assert.throws(
    () => new RemoteStandController(fakeStore(config), links.map((link, i) => ({ id: link.id, host: 'h', port: i, link })), os.tmpdir()),
    /has no owning node/);
  config.valves.forEach((v) => { v.node = 'a'; });
  config.sensors.forEach((s) => { s.node = 'b'; });
  assert.doesNotThrow(
    () => new RemoteStandController(fakeStore(config), links.map((link, i) => ({ id: link.id, host: 'h', port: i, link })), os.tmpdir()));
  config.valves[0].node = 'nope';
  assert.throws(
    () => new RemoteStandController(fakeStore(config), links.map((link, i) => ({ id: link.id, host: 'h', port: i, link })), os.tmpdir()),
    /not configured/);
});

test('duplicate node ids and an empty node list are refused', () => {
  const config = makeConfig();
  assert.throws(() => new RemoteStandController(fakeStore(config), [], os.tmpdir()), /at least one node/);
  const a = new FakeLink('a');
  assert.throws(() => new RemoteStandController(fakeStore(config), [{ id: 'a', link: a }, { id: 'a', link: a }], os.tmpdir()), /Duplicate/);
});

// ------------------------------------------------------------ recording ----

test('a recording written from node telemetry has the existing CSV format', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-rec-'));
  const config = makeConfig({ recording: { ...makeConfig().recording, directory: 'rec' } });
  const link = new FakeLink('gse');
  const stand = new RemoteStandController(fakeStore(config), [{ id: 'gse', host: 'h', port: 1, link }], dir);
  await stand.start();
  stand.clock.stop();
  try {
    link.emit('state', frame());
    link.emit('telemetry', frame({ readings: { P1: 12.5, P2: 7 } }));
    const started = stand.recorder.start('unit');
    assert.equal(started.ok, true);
    link.emit('log', { ev: 'log', level: 'command', message: 'V1 -> OPEN', src: 'op' });
    stand.tick(); stand.tick();
    const stream = stand.recorder.stream;
    const stopped = stand.recorder.stop('test');
    assert.equal(stopped.ok, true);
    await once(stream, 'close');       // the file is written asynchronously
    const csv = fs.readFileSync(path.join(dir, 'rec', started.file), 'utf8').trim().split('\n');
    const header = csv[0].split(',');
    assert.deepEqual(header.slice(0, 4), ['timestamp', 'elapsed_s', 'P1 Press One (psi)', 'P2 Press Two (psi)']);
    // Valve columns lead with the DC channel tag, as simulator and stand traces do.
    assert.ok(header.includes('DC1 Valve One (state)'));
    assert.ok(header.includes('DC2 Valve Two (state)'));
    assert.deepEqual(header.slice(-3), ['armed', 'sequence', 'event']);
    assert.equal(csv.length, 3);
    const row = csv[1].split(',');
    assert.equal(row[2], '12.500');
    assert.match(csv[1], /V1 -> OPEN/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
