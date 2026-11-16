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

import { RemoteStandController, validLogName } from './remote-stand.js';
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
    bangbang: [{ id: 'bb-1', side: 'L', sensor: 'P1', valve: 'V1', setpoint: 400, deadband: 10 }],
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
  assert.deepEqual(Object.keys(snap).filter((k) => !(k in realSnap)), ['armPower', 'scriptSequences', 'program', 'nodes']);

  assert.deepEqual(Object.keys(snap.valves), Object.keys(realSnap.valves));
  assert.deepEqual(Object.keys(snap.sensors), Object.keys(realSnap.sensors));
  for (const [id, v] of Object.entries(snap.valves)) {
    for (const k of ['state', 'at', 'source']) assert.ok(k in v, `valve ${id} lacks ${k}`);
  }
  assert.deepEqual(Object.keys(snap.controllers), Object.keys(realSnap.controllers));
  for (const id of Object.keys(realSnap.controllers)) {
    // `pandaFeatures: false` is the one addition: it tells the card to leave out the PANDA-only controls.
    assert.deepEqual(Object.keys(snap.controllers[id]).filter((k) => k !== 'pandaFeatures').sort(), Object.keys(realSnap.controllers[id]).sort());
    assert.equal(snap.controllers[id].pandaFeatures, false);
    assert.equal(realSnap.controllers[id].pandaFeatures, undefined, 'a legacy controller says nothing, and so keeps every control');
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
    tare: await stand.tare({ sensors: ['P1'] }),
    bangbang: await stand.bangbang.set('bb-1', { enabled: true }),
    seqStart: await stand.sequencer.start('seq-1'),
    seqStop: await stand.sequencer.stop('x'),
    pressStart: await stand.pressStep.start({ target: 100 }),
  };
  for (const [name, r] of Object.entries(results)) {
    assert.equal(r.ok, false, name);
    assert.match(r.error, /not available on the cRIO driver yet/, name);
  }
  // The PANDA has no part in a cRIO stand: said plainly, not as "yet".
  const panda = await stand.sequencer.sendToPanda('seq-1');
  assert.equal(panda.ok, false);
  assert.match(panda.error, /not used on the cRIO driver/);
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

// ------------------------------------------- phase 2: abort, bundle, blocks ----

const FULL = ['valves', 'arm', 'abort', 'blocks', 'bundle'];
const SEQ = [...FULL, 'sequences', 'scripts'];

/** A block the way the controller reports it in `blocks`. */
function block(over = {}) {
  return {
    enabled: false, active: false, phase: 'off', valve: 'V1', value: 412.5, enabledAt: null, openedAt: null,
    dwellLeftMs: 0, cycles: 0, fault: null, abortAbove: 1200, trip: null,
    sensor: 'P1', setpoint: 400, deadband: 10, maxOpenMs: 500, minIntervalMs: 250, maxOpenSeconds: 30, overpressure: null,
    ...over,
  };
}

test('ABORT and clear are requests to the node, and the latch is the node\'s', async () => {
  const { stand, link } = await make({}, FULL);
  link.requests.length = 0;
  link.handler = (op) => ({
    re: 1, ok: true,
    state: frame({ ev: 'state', abort: op === 'abort' ? { active: true, reason: 'Escape' } : { active: false, reason: null } }),
  });
  assert.deepEqual(await stand.abort('Escape'), { ok: true });
  assert.deepEqual(link.requests.map((r) => [r.op, r.args.reason]), [['abort', 'Escape']]);
  assert.equal(stand.snapshot().abort.active, true);
  assert.equal(stand.snapshot().abort.reason, 'Escape');
  assert.match((await stand.setArmed(true)).error, /ABORT/);

  assert.deepEqual(await stand.clearAbort('op'), { ok: true });
  assert.equal(stand.snapshot().abort.active, false);
  assert.match((await stand.clearAbort('op')).error, /No active abort/);
});

test('an ABORT that cannot be delivered says so rather than pretending', async () => {
  const { stand, link } = await make({}, FULL);
  link.down();
  const res = await stand.abort('x');
  assert.equal(res.ok, false);
  assert.match(res.error, /not delivered.*not connected/);
});

test('one node aborting is relayed to the others', async () => {
  const config = makeConfig({
    valves: [{ id: 'G1', name: 'g', safeState: 'closed' }, { id: 'X1', name: 'x', safeState: 'closed' }],
    sensors: [], bangbang: [],
  });
  const gse = new FakeLink('gse', FULL);
  const veh = new FakeLink('vehicle', FULL);
  const stand = new RemoteStandController(fakeStore(config), [
    { id: 'gse', host: 'a', port: 1, link: gse, valves: ['G1'] },
    { id: 'vehicle', host: 'b', port: 2, link: veh, valves: ['X1'] },
  ], os.tmpdir(), { station: 'lap' });
  await stand.start();
  stand.clock.stop();
  veh.requests.length = 0;
  gse.emit('state', frame({ ev: 'state', valves: {}, readings: {}, abort: { active: true, reason: 'PT over' } }));
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(veh.requests.map((r) => r.op), ['abort']);
  assert.match(veh.requests[0].args.reason, /node gse: PT over/);
});

test('the configuration is pushed to a disarmed node and the sync state follows the hash', async () => {
  const { stand, link } = await make({}, FULL);
  const sent = link.requests.find((r) => r.op === 'bundle.activate');
  assert.ok(sent, 'no bundle.activate was sent on connect');
  const bundle = JSON.parse(sent.args.text);
  assert.deepEqual(bundle.stand.valves.map((v) => v.id), ['V1', 'V2']);
  assert.deepEqual(bundle.stand.sensors, ['P1', 'P2']);
  assert.equal(bundle.stand.bangbang[0].id, 'bb-1');
  assert.deepEqual(bundle.stand.autosequences, [], 'autosequences run on the controller, so they are in the bundle');
  assert.deepEqual(bundle.scripts, {}, 'no program store, no scripts');
  assert.equal(bundle.stand.alerts, undefined, 'alert bounds and the UI are not');
  assert.equal(stand.snapshot().driver.devices[0].sync, 'in-sync');

  // The controller reports a different hash: the screen must say so.
  link.emit('telemetry', frame({ seq: 2, bundleHash: 'someone-elses' , armed: true }));
  assert.equal(stand.snapshot().driver.devices[0].sync, 'differs');
});

test('an armed node is offered the bundle once; a disarm-first answer is a deferral, retried on disarm', async () => {
  const config = makeConfig();
  const link = new FakeLink('gse', FULL);
  link.up = function up() {
    this.ready = true;
    this.hello = { controller: 'fake', node: this.id, caps: this.caps, armed: true, bundleHash: 'old' };
    this.emit('ready', this.hello);
  };
  link.handler = (op) => (op === 'bundle.activate'
    ? { re: 1, ok: false, error: 'cannot activate a configuration while ARMED - disarm first (only changes to sequences may be activated while armed)' }
    : { re: 1, ok: true });
  const stand = new RemoteStandController(fakeStore(config), [{ id: 'gse', host: 'h', port: 1, link }], os.tmpdir(), { station: 'lap' });
  await stand.start();
  stand.clock.stop();
  await new Promise((r) => setImmediate(r));
  const sends = () => link.requests.filter((r) => r.op === 'bundle.activate').length;
  assert.equal(sends(), 1, 'offered once while armed: the controller takes sequence-only changes');
  const dev = () => stand.snapshot().driver.devices[0];
  assert.equal(dev().sync, 'differs');
  assert.match(dev().syncReason, /ARMED/);
  assert.equal(stand.syncDetail(stand.nodes[0]).refused, false, 'a deferral is not a verdict');
  assert.ok(stand.events.some((e) => /different configuration/.test(e.message)));

  for (let i = 2; i < 6; i++) link.emit('telemetry', frame({ seq: i, armed: true, bundleHash: 'old' }));
  await new Promise((r) => setImmediate(r));
  assert.equal(sends(), 1, 'not offered again every frame');

  link.handler = () => ({ re: 1, ok: true });
  link.emit('telemetry', frame({ seq: 9, armed: false, bundleHash: 'old' }));
  await new Promise((r) => setImmediate(r));
  assert.equal(sends(), 2, 'goes when it disarms');
  assert.equal(dev().sync, 'in-sync');
});

test('a node that is running a sequence or in ABORT is not sent a bundle; it goes when that ends', async () => {
  const config = makeConfig();
  const link = new FakeLink('gse', SEQ);
  link.up = function up() {
    this.ready = true;
    this.hello = { controller: 'fake', node: this.id, caps: this.caps, bundleHash: 'old' };
    this.emit('ready', this.hello);
  };
  const stand = new RemoteStandController(fakeStore(config), [{ id: 'gse', host: 'h', port: 1, link }], os.tmpdir(), { station: 'lap' });
  link.start = () => {};
  await stand.start();
  stand.clock.stop();
  link.emit('telemetry', frame({ seq: 1, bundleHash: 'old', sequence: { running: true, id: 's', name: 'S', source: 'script', t: 1, hold: null } }));
  link.up();
  await new Promise((r) => setImmediate(r));
  const sends = () => link.requests.filter((r) => r.op === 'bundle.activate').length;
  assert.equal(sends(), 0);
  assert.match(stand.syncDetail(stand.nodes[0]).reason, /sequence is running/);
  link.emit('telemetry', frame({ seq: 2, bundleHash: 'old', sequence: null }));
  await new Promise((r) => setImmediate(r));
  assert.equal(sends(), 1);
});

test('a refused configuration is logged once and not re-sent in a loop', async () => {
  const config = makeConfig();
  const link = new FakeLink('gse', FULL);
  link.handler = (op) => (op === 'bundle.activate' ? { re: 1, ok: false, error: 'bad regulator' } : { re: 1, ok: true });
  const stand = new RemoteStandController(fakeStore(config), [{ id: 'gse', host: 'h', port: 1, link }], os.tmpdir(), { station: 'lap' });
  await stand.start();
  stand.clock.stop();
  await new Promise((r) => setImmediate(r));
  for (let i = 2; i < 6; i++) link.emit('telemetry', frame({ seq: i, bundleHash: null }));
  await new Promise((r) => setImmediate(r));
  assert.equal(link.requests.filter((r) => r.op === 'bundle.activate').length, 1);
  assert.equal(stand.events.filter((e) => /refused the configuration: bad regulator/.test(e.message)).length, 1);
});

test('the bang-bang card is fed from the controller\'s block, and its valve is drawn as owned', async () => {
  const { stand, link } = await make({}, FULL);
  link.emit('telemetry', frame({
    seq: 2,
    valves: { V1: { state: 'open', owner: 'block:bb-1', at: 495, src: 'block:bb-1' }, V2: { state: 'open', owner: null, at: 490, src: 'init' } },
    blocks: { 'bb-1': block({ enabled: true, active: true, phase: 'filling', enabledAt: 494, cycles: 3 }) },
  }));
  const snap = stand.snapshot();
  const c = snap.controllers['bb-1'];
  assert.equal(c.enabled, true);
  assert.equal(c.liveSince, 1_699_999_994_000);
  assert.equal(c.board.state, 'SUS');
  assert.equal(c.board.pressure, 412.5);
  assert.equal(c.board.stale, false);
  assert.equal(c.awaiting, null);
  assert.equal(c.output, true);
  assert.equal(c.cycles, 3);
  assert.equal(c.abortAbove, 1200);
  assert.equal(snap.valves.V1.bb, 'bb-1');
  assert.equal(snap.valves.V1.bbSince, 1_699_999_994_000);
  assert.equal(stand.bangbang.isLive('bb-1'), true);
  assert.equal(stand.bangbang.ownedValves().get('V1').id, 'bb-1');
});

test('bang-bang settings go to the node as block.set; PANDA-only controls and abortAbove do not', async () => {
  const { stand, link } = await make({}, FULL);
  link.requests.length = 0;
  assert.equal((await stand.bangbang.set('bb-1', { id: 'bb-1', enabled: true, setpoint: 450, ventTrigger: 900 }, 'op')).ok, true);
  assert.deepEqual(link.requests.map((r) => [r.op, r.args]), [['block.set', { id: 'bb-1', enabled: true, setpoint: 450 }]]);
  assert.match(link.requests[0].opts.src, /^op@/);

  link.requests.length = 0;
  assert.match((await stand.bangbang.set('bb-1', { abortAbove: 9000 })).error, /stand config/);
  assert.match((await stand.bangbang.set('bb-1', { vent: true })).error, /not available/);
  assert.match((await stand.bangbang.set('bb-1', { predictive: true })).error, /not available/);
  assert.match((await stand.bangbang.set('nope', { enabled: true })).error, /Unknown controller/);
  assert.equal(link.requests.length, 0);

  link.handler = () => ({ re: 1, ok: false, error: 'bb-1 requires the stand to be ARMED' });
  assert.match((await stand.bangbang.set('bb-1', { enabled: true })).error, /ARMED/);
});

test('the GN2 press loop is the gn2Press block', async () => {
  const gn2Press = { name: 'GN2 COPV', valve: 'V1', isolationValve: 'V2', sensor: 'P2', setpoint: 500, deadband: 25, overpressure: 4600 };
  const { stand, link } = await make({ gn2Press }, FULL);
  assert.equal(stand.snapshot().gn2Press.available, false, 'no block reported yet');
  link.emit('telemetry', frame({
    seq: 2,
    blocks: { gn2Press: block({ enabled: true, sensor: 'P2', setpoint: 500, deadband: 25, overpressure: 4600, enabledAt: 499, trip: { at: 498, value: 4700, sensor: 'P2', limit: 4600 } }) },
  }));
  const g = stand.snapshot().gn2Press;
  assert.equal(g.available, true);
  assert.equal(g.enabled, true);
  assert.equal(g.sensor, 'P2');
  assert.equal(g.overpressure, 4600);
  assert.equal(g.isolationValve, 'V2');
  assert.equal(g.trip.at, 1_699_999_998_000);

  link.requests.length = 0;
  await stand.gn2Press.set({ sensor: 'P1', setpoint: 600, junk: 1 }, 'op');
  assert.deepEqual(link.requests[0].args, { id: 'gn2Press', sensor: 'P1', setpoint: 600 });
  const bundle = JSON.parse(stand.bundleFor(stand.nodes[0]).text);
  assert.equal(bundle.stand.gn2Press.valve, 'V1');
});

// ------------------------------------------------- phase 2: tare, feedback, GOX purge, black box ----

const PHASE2 = [...FULL, 'tare', 'feedback', 'blackbox'];

test('tare resolves ids on GC, asks the owning node, and reports what the controller zeroed', async () => {
  const { stand, link } = await make({}, PHASE2);
  link.emit('state', frame({ tare: { P1: 0, P2: 0 } }));
  link.requests.length = 0;
  link.handler = () => ({ re: 1, ok: true, tared: ['P1'], skipped: ['P2'], state: frame({ ev: 'state', tare: { P1: 3.2, P2: 0 } }) });
  const res = await stand.tare({ sensors: ['P1', 'P2'] }, 'op');
  assert.deepEqual([res.ok, res.tared, res.unsupported, res.skipped], [true, ['P1'], ['P2'], ['P2']]);
  assert.deepEqual(link.requests.map((r) => [r.op, r.args]), [['tare', { sensors: ['P1', 'P2'] }]]);
  assert.match(link.requests[0].opts.src, /^op@/);
  // The new offset comes from the node's frame; the controller wrote the log line, GC adds none.
  assert.equal(stand.snapshot().sensors.P1.tare, 3.2);
  assert.equal(stand.events.some((e) => /TARE/.test(e.message)), false);

  link.requests.length = 0;
  await stand.tare({ sensors: ['P1'], clear: true }, 'op');
  assert.deepEqual(link.requests[0].args, { sensors: ['P1'], clear: true });
});

test('tare by kind covers only sensors a node can zero; unknown ones and an empty request are refused before any request', async () => {
  const config = makeConfig();
  config.sensors[0].kind = 'pressure';
  config.sensors[1].kind = 'pressure';
  const { stand, link } = await make(config, PHASE2);
  link.emit('state', frame({ tare: { P1: 0 } }));        // P2 is not zeroable
  link.requests.length = 0;
  link.handler = () => ({ re: 1, ok: true, tared: ['P1'], skipped: [] });
  assert.equal((await stand.tare({ kind: 'pressure' })).ok, true);
  assert.deepEqual(link.requests[0].args.sensors, ['P1']);

  link.requests.length = 0;
  assert.match((await stand.tare({ kind: 'temperature' })).error, /No tareable temperature sensors/);
  assert.match((await stand.tare({ sensors: ['P1', 'ZZ'] })).error, /Unknown sensor\(s\): ZZ/);
  assert.match((await stand.tare({})).error, /Specify sensors\[\] or kind/);
  assert.equal(link.requests.length, 0);
});

test('tare is refused for a node without the capability, or one that is down; a refusal from the controller passes through', async () => {
  const noTare = await make({}, FULL);
  noTare.link.requests.length = 0;
  assert.match((await noTare.stand.tare({ sensors: ['P1'] })).error, /not available/);
  assert.equal(noTare.link.requests.length, 0);

  const { stand, link } = await make({}, PHASE2);
  link.handler = () => ({ re: 1, ok: false, error: 'P1 is under active regulator control - turn the regulator off before taring it' });
  assert.match((await stand.tare({ sensors: ['P1'] })).error, /under active regulator control/);
  link.down();
  assert.match((await stand.tare({ sensors: ['P1'] })).error, /not connected/);
});

test('tare with two nodes sends each its own sensors, and says which node failed', async () => {
  const config = makeConfig({
    valves: [{ id: 'G1', name: 'g', safeState: 'closed' }, { id: 'X1', name: 'x', safeState: 'closed' }],
    sensors: [{ id: 'GP', name: 'g' }, { id: 'XP', name: 'x' }], bangbang: [],
  });
  const gse = new FakeLink('gse', PHASE2);
  const veh = new FakeLink('vehicle', PHASE2);
  const stand = new RemoteStandController(fakeStore(config), [
    { id: 'gse', host: 'a', port: 1, link: gse, valves: ['G1'], sensors: ['GP'] },
    { id: 'vehicle', host: 'b', port: 2, link: veh, valves: ['X1'], sensors: ['XP'] },
  ], os.tmpdir(), { station: 'lap' });
  await stand.start();
  stand.clock.stop();
  gse.requests.length = 0; veh.requests.length = 0;
  gse.handler = () => ({ re: 1, ok: true, tared: ['GP'], skipped: [] });
  veh.handler = () => ({ re: 1, ok: false, error: 'nothing was tared' });
  const res = await stand.tare({ sensors: ['GP', 'XP'] });
  assert.equal(res.ok, false);
  assert.match(res.error, /vehicle: nothing was tared.*already zeroed: GP/);
  assert.deepEqual(gse.requests[0].args.sensors, ['GP']);
  assert.deepEqual(veh.requests[0].args.sensors, ['XP']);
});

test('a tare field is in the snapshot only for channels the node can zero, and goes with the node', async () => {
  const { stand, link } = await make({}, PHASE2);
  link.emit('telemetry', frame({ tare: { P1: 1.23456 } }));
  const snap = stand.snapshot();
  assert.equal(snap.sensors.P1.tare, 1.2346);
  assert.equal('tare' in snap.sensors.P2, false);
  link.down();
  assert.equal('tare' in stand.snapshot().sensors.P1, false);
});

test('tank level tares reuse the legacy arithmetic: head across the pair, kept on GC, pruned with the config', async () => {
  const config = makeConfig({
    pid: { components: [{ id: 'TK-1', type: 'tank', level: { bottomSensor: 'P1', topSensor: 'P2' } }] },
  });
  const link = new FakeLink('gse', PHASE2);
  const store = fakeStore(config);
  const stand = new RemoteStandController(store, [{ id: 'gse', host: 'h', port: 1, link }], os.tmpdir(), { station: 'lap' });
  await stand.start();
  stand.clock.stop();
  link.emit('telemetry', frame({ readings: { P1: 15.5, P2: 5 } }));

  const res = await stand.tareTankLevels({}, 'op');
  assert.deepEqual([res.ok, res.tared], [true, ['TK-1']]);
  assert.deepEqual(stand.snapshot().tankLevelTares, { 'TK-1': 10.5 });
  assert.ok(stand.events.some((e) => /TANK LEVEL TARE/.test(e.message)));
  assert.equal((await stand.tareTankLevels({ tanks: ['nope'] })).ok, false);

  await stand.tareTankLevels({ clear: true });
  assert.deepEqual(stand.snapshot().tankLevelTares, {});

  await stand.tareTankLevels({});
  config.pid = { components: [] };
  store.emit('reload', config, ['pid']);
  assert.deepEqual(stand.snapshot().tankLevelTares, {}, 'a tank the config no longer levels loses its tare');
  assert.match((await stand.tareTankLevels({})).error, /No tanks are configured for level/);
});

test('a valve coil current becomes dc in the shape the pages read, with the controller fault', async () => {
  const { stand, link } = await make({}, PHASE2);
  link.emit('telemetry', frame({
    valves: {
      V1: { state: 'open', owner: null, at: 499, src: 'op', amps: 0.02, energized: false, fault: 'commanded ENERGIZED, measured 0.02 A' },
      V2: { state: 'open', owner: null, at: 490, src: 'init', amps: 0.5, energized: true, fault: null },
    },
  }));
  const v = stand.snapshot().valves;
  assert.deepEqual(v.V1.dc, { id: 'DC1', amps: 0.02, energized: false, fault: 'commanded ENERGIZED, measured 0.02 A' });
  assert.deepEqual(v.V2.dc, { id: 'DC2', amps: 0.5, energized: true });

  // A node that does not measure current sends no amps: no dc, so the pages draw no indicator.
  link.emit('telemetry', frame({ seq: 9 }));
  assert.equal('dc' in stand.snapshot().valves.V1, false);
  // And the readings go with the link.
  link.emit('telemetry', frame({ seq: 10, valves: { V1: { state: 'open', owner: null, at: 499, src: 'op', amps: 0.5, energized: true } } }));
  assert.equal('dc' in stand.snapshot().valves.V1, true);
  link.down();
  assert.equal('dc' in stand.snapshot().valves.V1, false);
});

test('the feedback policy of the stand goes into the bundle, and only when there is one', async () => {
  const none = await make({}, PHASE2);
  assert.equal(JSON.parse(none.stand.bundleFor(none.stand.nodes[0]).text).stand.feedback, undefined);
  const { stand } = await make({ feedback: { thresholdA: 0.2, settleMs: 300, trip: true, junk: 1 } }, PHASE2);
  const bundle = JSON.parse(stand.bundleFor(stand.nodes[0]).text);
  assert.deepEqual(bundle.stand.feedback, { thresholdA: 0.2, settleMs: 300, trip: true });
});

const goxConfig = () => ({
  valves: [...makeConfig().valves, { id: 'SV-GOX-PURGE', name: 'GOX purge', safeState: 'closed', channel: 6 }],
  sensors: [...makeConfig().sensors, { id: 'TC3', name: 'Dragon', units: 'F', decimals: 1 }],
});

function goxBlock(over = {}) {
  return {
    kind: 'goxPurge', enabled: false, active: false, phase: 'off', valve: 'SV-GOX-PURGE', sensor: 'TC3', value: -250,
    enabledAt: null, openedAt: null, closedAt: null, dwellLeftMs: 0, settings: null, lastOff: null, fault: null, ...over,
  };
}

test('the purge loop goes into the bundle only on a node that owns both its valve and its thermocouple', async () => {
  const { stand } = await make(goxConfig(), PHASE2);
  assert.deepEqual(JSON.parse(stand.bundleFor(stand.nodes[0]).text).stand.goxPurge, { valve: 'SV-GOX-PURGE', sensor: 'TC3' });
  const without = await make({}, PHASE2);
  assert.equal(JSON.parse(without.stand.bundleFor(without.stand.nodes[0]).text).stand.goxPurge, undefined);

  const gse = new FakeLink('gse', PHASE2);
  const veh = new FakeLink('vehicle', PHASE2);
  const split = new RemoteStandController(fakeStore({ ...makeConfig(), ...goxConfig(), bangbang: [] }), [
    { id: 'gse', host: 'a', port: 1, link: gse, valves: ['V1', 'V2', 'SV-GOX-PURGE'], sensors: ['P1', 'P2'] },
    { id: 'vehicle', host: 'b', port: 2, link: veh, sensors: ['TC3'] },
  ], os.tmpdir());
  assert.equal(JSON.parse(split.bundleFor(split.nodes[0]).text).stand.goxPurge, undefined, 'valve and sensor on different nodes');
  assert.equal(JSON.parse(split.bundleFor(split.nodes[1]).text).stand.goxPurge, undefined);
});

test('GOX purge: the legacy body becomes block.set, and the snapshot has the legacy shape on the GC clock', async () => {
  const { stand, link } = await make(goxConfig(), PHASE2);
  assert.equal(stand.snapshot().goxPurge.available, false, 'no block reported yet');
  assert.match((await stand.goxPurge.set({ enable: true })).error, /no SV-GOX-PURGE/);

  link.emit('telemetry', frame({
    seq: 2,
    blocks: {
      goxPurge: goxBlock({
        enabled: true, active: true, phase: 'purging', enabledAt: 498, openedAt: 499, closedAt: 495,
        settings: { openAt: -200, closeAt: -280, maxOpenMs: 4000, dwellMs: 2000 },
        lastOff: { reason: 'stand disarmed', at: 400, src: 'disarm' },
      }),
    },
  }));
  const g = stand.snapshot().goxPurge;
  assert.deepEqual(Object.keys(g).sort(),
    ['available', 'closedAt', 'enabled', 'enabledAt', 'limits', 'lastOff', 'openedAt', 'sensor', 'settings', 'valve'].sort());
  assert.deepEqual([g.available, g.valve, g.sensor, g.enabled], [true, 'SV-GOX-PURGE', 'TC3', true]);
  assert.equal(g.enabledAt, 1_699_999_998_000);          // frame.time is 1700000000, t 500
  assert.equal(g.openedAt, 1_699_999_999_000);
  assert.equal(g.closedAt, 1_699_999_995_000);
  assert.deepEqual(g.settings, { openAt: -200, closeAt: -280, maxOpenMs: 4000, dwellMs: 2000 });
  assert.deepEqual(g.lastOff, { reason: 'stand disarmed', at: 1_699_999_900_000, source: 'disarm' });
  assert.deepEqual(g.limits, { maxOpenMs: 60000, dwellMs: 60000 });

  link.requests.length = 0;
  assert.equal((await stand.goxPurge.set({ enable: true, openAt: '-200', closeAt: -280, maxOpenMs: 4000, dwellMs: 2000, junk: 1 }, 'op')).ok, true);
  assert.deepEqual(link.requests.map((r) => [r.op, r.args]),
    [['block.set', { id: 'goxPurge', enabled: true, openAt: -200, closeAt: -280, maxOpenMs: 4000, dwellMs: 2000 }]]);
  link.requests.length = 0;
  await stand.goxPurge.set({ enable: false }, 'op');
  assert.deepEqual(link.requests[0].args, { id: 'goxPurge', enabled: false });
  link.requests.length = 0;
  await stand.goxPurge.set({ maxOpenMs: 3000 }, 'op');
  assert.deepEqual(link.requests[0].args, { id: 'goxPurge', maxOpenMs: 3000 });
  link.requests.length = 0;
  assert.deepEqual(await stand.goxPurge.set({}, 'op'), { ok: true });
  assert.equal(link.requests.length, 0);

  // Off: the legacy snapshot reports no enable time and no close time.
  link.emit('telemetry', frame({ seq: 3, blocks: { goxPurge: goxBlock({ settings: { openAt: -200, closeAt: -280, maxOpenMs: 4000, dwellMs: 2000 }, closedAt: 495 }) } }));
  const off = stand.snapshot().goxPurge;
  assert.deepEqual([off.enabled, off.enabledAt, off.closedAt, off.openedAt], [false, 0, null, null]);
});

test('GOX purge refusals from the controller reach the card unchanged, and a node without blocks says so', async () => {
  const { stand, link } = await make(goxConfig(), PHASE2);
  link.emit('telemetry', frame({ seq: 2, blocks: { goxPurge: goxBlock() } }));
  link.handler = () => ({ re: 1, ok: false, error: 'GOX purge requires the stand to be ARMED' });
  assert.match((await stand.goxPurge.set({ enable: true })).error, /ARMED/);

  const noBlocks = await make(goxConfig(), ['valves', 'arm', 'bundle']);
  noBlocks.link.emit('telemetry', frame({ seq: 2, blocks: { goxPurge: goxBlock() } }));
  assert.match((await noBlocks.stand.goxPurge.set({ enable: true })).error, /not available/);
});

test('the black-box list is per node, names a node that is down, and skips one without the capability', async () => {
  const config = makeConfig({
    valves: [{ id: 'G1', name: 'g', safeState: 'closed' }, { id: 'X1', name: 'x', safeState: 'closed' }],
    sensors: [], bangbang: [],
  });
  const gse = new FakeLink('gse', PHASE2);
  const veh = new FakeLink('vehicle', PHASE2);
  const plain = new FakeLink('plain', FULL);
  const stand = new RemoteStandController(fakeStore(config), [
    { id: 'gse', host: 'a', port: 1, link: gse, valves: ['G1'] },
    { id: 'vehicle', host: 'b', port: 2, link: veh, valves: ['X1'] },
    { id: 'plain', host: 'c', port: 3, link: plain },
  ], os.tmpdir());
  await stand.start();
  stand.clock.stop();
  gse.handler = () => ({ re: 1, ok: true, files: [{ name: 'bb_20260101_101010.csv', bytes: 42, mtime: 1.5e9, open: false }] });
  veh.down('cable out');
  const res = await stand.listLogs();
  assert.deepEqual(res.nodes.map((n) => n.node), ['gse', 'vehicle']);
  assert.equal(res.nodes[0].files[0].name, 'bb_20260101_101010.csv');
  assert.deepEqual([res.nodes[1].files, res.nodes[1].error], [[], 'not connected']);
});

test('a black-box file streams in chunks as the exact bytes, and a bad name or node never reaches the controller', async () => {
  const { stand, link } = await make({}, PHASE2);
  const bytes = Buffer.from([...'t,time\n'].map((c) => c.charCodeAt(0)).concat([0xe9, 0x0a, 0x31]));   // a non-ASCII byte in the middle
  link.requests.length = 0;
  link.handler = (op, args) => {
    assert.equal(op, 'log.fetch');
    const part = bytes.subarray(args.offset, args.offset + 4);
    return { re: 1, ok: true, data: part.toString('latin1'), offset: args.offset, bytes: bytes.length, eof: args.offset + part.length >= bytes.length };
  };
  const got = [];
  for await (const c of stand.streamLog('gse', 'bb_20260101_101010.csv')) got.push(c);
  assert.ok(got.length >= 3, 'fetched in more than one chunk');
  assert.deepEqual(Buffer.concat(got), bytes);
  assert.deepEqual(link.requests.map((r) => r.args.offset), [0, 4, 8]);

  link.requests.length = 0;
  for (const [node, name] of [['gse', '../stand.json'], ['gse', 'bb_x.csv/../../x'], ['gse', 'bb_.csv'], ['gse', 'other.csv'], ['nope', 'bb_20260101_101010.csv']]) {
    await assert.rejects(stand.streamLog(node, name).next(), (e) => e.status === 404, `${node}/${name}`);
  }
  assert.equal(link.requests.length, 0);

  link.handler = () => ({ re: 1, ok: false, error: '[Errno 2] No such file or directory: bb_20260101_101011.csv' });
  await assert.rejects(stand.streamLog('gse', 'bb_20260101_101011.csv').next(), (e) => e.status === 404);
  link.down();
  await assert.rejects(stand.streamLog('gse', 'bb_20260101_101010.csv').next(), (e) => e.status === 503);
});

test('validLogName accepts what the controller writes and nothing path-like', () => {
  assert.equal(validLogName('bb_20260101_101010.csv'), true);
  for (const bad of ['', 'bb_.csv', 'bb_a/b.csv', 'bb_a\\b.csv', '..', 'bb_..csv', 'bb_a.b.csv', 'x_20260101.csv', 'bb_20260101_101010.csv.exe', null, 7]) {
    assert.equal(validLogName(bad), false, String(bad));
  }
});

test('the device entry reports sync for the header chip, and the bang-bang cards are told they have no PANDA controls', async () => {
  const { stand, link } = await make({}, FULL);
  assert.equal(stand.snapshot().driver.devices[0].sync, 'in-sync');
  link.emit('telemetry', frame({ seq: 2, bundleHash: 'other' }));
  assert.equal(stand.snapshot().driver.devices[0].sync, 'differs');
  assert.equal(stand.snapshot().nodes[0].sync, 'differs');
  // Without a block frame (no configuration yet) the inert controller says the same.
  assert.equal(stand.snapshot().controllers['bb-1'].pandaFeatures, false);
  link.emit('telemetry', frame({ seq: 3, blocks: { 'bb-1': block({}) } }));
  assert.equal(stand.snapshot().controllers['bb-1'].pandaFeatures, false);
});

test('a coil-current drill is a sim.feedback request, and needs a node with the plant backend', async () => {
  const { stand, link } = await make({}, [...PHASE2, 'sim']);
  link.requests.length = 0;
  link.handler = () => ({ re: 1, ok: true, valve: 'V1', amps: 0 });
  assert.equal((await stand.simCommand({ id: 'V1', amps: 0 }, 'op')).ok, true);
  assert.deepEqual(link.requests.map((r) => [r.op, r.args]), [['sim.feedback', { valve: 'V1', amps: 0 }]]);
  await stand.simCommand({ id: 'V1', amps: null }, 'op');
  assert.deepEqual(link.requests[1].args, { valve: 'V1', amps: null });
  assert.ok(stand.events.some((e) => /coil current released/.test(e.message)));

  const noSim = await make({}, PHASE2);
  assert.match((await noSim.stand.simCommand({ id: 'V1', amps: 0 })).error, /no simulator controls/);
});

// ----------------------------------------------- sequences and scripts ----

const seqFrame = (over = {}) => ({
  running: true, id: 'seq-1', name: 'One', style: 'danger', source: 'timeline', t: 1.5,
  hold: null, gates: 0, duration: 10, step: 3, steps: 9, nextAt: 2, file: 'stand.json', line: 0, waiting: 'at T+2.00', stack: ['seq-1'], guards: [],
  ...over,
});

async function makeSeq(over = {}, handler) {
  const config = makeConfig(over);
  const link = new FakeLink('gse', SEQ);
  if (handler) link.handler = handler;
  const stand = new RemoteStandController(fakeStore(config), [{ id: 'gse', host: 'h', port: 1, link }], os.tmpdir(), { station: 'lap' });
  await stand.start();
  stand.clock?.stop();
  await new Promise((r) => setImmediate(r));
  return { stand, link, config };
}

test('the sequencer adapter: legacy snapshot shape from the telemetry block, null is idle', async () => {
  const { stand, link } = await makeSeq();
  assert.equal(stand.sequencer.running, false);
  assert.deepEqual(stand.snapshot().sequence, { running: false, id: null, name: null, t: 0, duration: 0, step: 0, steps: 0 });
  link.emit('telemetry', frame({ seq: 2, sequence: seqFrame() }));
  const q = stand.snapshot().sequence;
  assert.equal(stand.sequencer.running, true);
  assert.equal(stand.sequencer.active.cfg.id, 'seq-1', 'the recorder reads active.cfg.id');
  for (const k of ['running', 'id', 'name', 't', 'duration', 'step', 'steps', 'hold', 'gates', 'nextAt']) assert.ok(k in q, k);
  assert.equal(q.step, 3);
  link.emit('telemetry', frame({ seq: 3, sequence: null }));
  assert.equal(stand.sequencer.running, false);
  assert.equal(stand.sequencer.active, null);
});

test('sequencer.start / stop / proceed are requests to the controller; refusals come back as they are said', async () => {
  const { stand, link } = await makeSeq({}, (op) => (op === 'seq.start' ? { re: 1, ok: false, error: '"One" requires the stand to be ARMED' } : { re: 1, ok: true }));
  let res = await stand.sequencer.start('seq-1', 'operator');
  assert.equal(res.ok, false);
  assert.match(res.error, /ARMED/);
  assert.deepEqual(link.requests.find((r) => r.op === 'seq.start').args, { id: 'seq-1' });
  assert.match(link.requests.find((r) => r.op === 'seq.start').opts.src, /^operator@lap$/);
  res = await stand.sequencer.stop('because', 'operator');
  assert.equal(res.ok, true);
  assert.deepEqual(link.requests.find((r) => r.op === 'seq.stop').args, { reason: 'because' });
  assert.equal((await stand.sequencer.proceed({}, 'operator')).ok, false, 'no token, no request');
  assert.equal(link.requests.filter((r) => r.op === 'seq.proceed').length, 0);
  assert.match((await stand.sequencer.sendToPanda('x')).error, /not used on the cRIO driver/);
});

test('hold point: proceed sends the token telemetry showed, and the controller\'s stale-token refusal is returned', async () => {
  const { stand, link } = await makeSeq({}, (op, args) => (op === 'seq.proceed' && args.token !== 'h2'
    ? { re: 1, ok: false, error: 'stale token' } : { re: 1, ok: true }));
  link.emit('telemetry', frame({ seq: 2, sequence: seqFrame({ source: 'script', hold: { label: 'Go?', waited: 1, timeout: 0, kind: 'point', token: 'h2' } }) }));
  const h = stand.snapshot().sequence.hold;
  assert.equal(h.kind, 'point');
  assert.equal(h.token, 'h2');
  assert.equal((await stand.sequencer.proceed({ token: h.token }, 'operator')).ok, true);
  assert.deepEqual(link.requests.filter((r) => r.op === 'seq.proceed').at(-1).args, { token: 'h2' });
  const stale = await stand.sequencer.proceed({ token: 'h1' }, 'operator');
  assert.equal(stale.ok, false);
  assert.match(stale.error, /stale/);
});

test('script sequences the controller lists reach the snapshot, hidden ones with their flag', async () => {
  const { stand } = await makeSeq({}, (op) => (op === 'seq.list'
    ? { re: 1, ok: true, sequences: [
      { id: 'seq-a', label: 'A', source: 'timeline', hidden: false },
      { id: 'copv_press', label: 'COPV press', source: 'script', requiresArm: true, confirm: true, hidden: false, abbrev: 'COPV' },
      { id: 'secret', label: 'Secret', source: 'script', hidden: true },
    ] } : { re: 1, ok: true }));
  const list = stand.snapshot().scriptSequences;
  assert.deepEqual(list.map((s) => s.id), ['copv_press', 'secret'], 'timeline sequences come from the config, not here');
  assert.equal(list[0].name, 'COPV press');
  assert.equal(list[0].confirm, true);
  assert.equal(list[1].hidden, true);
});

test('the bundle carries autosequences, the abort sequence id and the script files; stand has nothing volatile', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-rs-scripts-'));
  const { ProgramStore } = await import('./program-store.js');
  try {
    fs.writeFileSync(path.join(dir, 'a.py'), 'from standscript import *\n');
    const store = new ProgramStore(dir, { watch: false });
    const config = makeConfig({
      safety: { requireArmToActuate: true, abortSequenceId: 'seq-abort' },
      autosequences: [{ id: 'seq-abort', name: 'ABORT', steps: [] }],
    });
    const link = new FakeLink('gse', SEQ);
    const stand = new RemoteStandController(fakeStore(config), [{ id: 'gse', host: 'h', port: 1, link }], os.tmpdir(), { programStore: store, localChecker: async () => ({ valid: true, diagnostics: [], summary: null, error: null }) });
    await stand.start();
    stand.clock?.stop();
    const a = stand.bundleFor(stand.nodes[0]);
    const b = stand.bundleFor(stand.nodes[0]);
    assert.equal(a.text, b.text, 'deterministic: no timestamps');
    const parsed = JSON.parse(a.text);
    assert.deepEqual(parsed.scripts, { 'a.py': 'from standscript import *\n' });
    assert.equal(parsed.stand.safety.abortSequenceId, 'seq-abort');
    assert.equal(parsed.stand.autosequences[0].id, 'seq-abort');
    assert.equal(parsed.scripts && parsed.stand.scripts, undefined);
    // a changed script changes the hash
    fs.writeFileSync(path.join(dir, 'a.py'), 'from standscript import *\n# edit\n');
    store.readAll();
    assert.notEqual(stand.bundleFor(stand.nodes[0]).hash, a.hash);
    await stand.shutdown();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a refusal with diagnostics: sync differs with the reason, ONE log line, no resend, diagnostics kept for the Scripts tab', async () => {
  const diagnostics = [
    { file: 'a.py', line: 3, col: 5, message: 'unknown name X', severity: 'error' },
    { file: 'a.py', line: 4, col: 1, message: 'unknown name Y', severity: 'error' },
  ];
  const { stand, link } = await makeSeq({}, (op) => (op === 'bundle.activate'
    ? { re: 1, ok: false, error: 'scripts did not check: 2 error(s)', diagnostics } : { re: 1, ok: true }));
  for (let i = 2; i < 8; i++) link.emit('telemetry', frame({ seq: i, bundleHash: null }));
  await new Promise((r) => setImmediate(r));
  assert.equal(link.requests.filter((r) => r.op === 'bundle.activate').length, 1);
  assert.equal(stand.events.filter((e) => /refused the configuration/.test(e.message)).length, 1, 'one line, not one per diagnostic');
  const d = stand.syncDetail(stand.nodes[0]);
  assert.equal(d.state, 'differs');
  assert.equal(d.refused, true);
  assert.equal(d.diagnostics, 2);
  assert.deepEqual(stand.scriptsStatus().sync[0].refusal.diagnostics, diagnostics);
  assert.equal(stand.snapshot().driver.devices[0].sync, 'differs', 'the CONFIG DIFFERS chip stays');
  assert.match(stand.snapshot().driver.devices[0].syncReason, /did not check/);
  assert.equal(stand.snapshot().program.sync[0].refused, true);
});

test('a config reload re-offers a refused bundle once; a save is not reported as applied while the controller differs', async () => {
  let refuse = true;
  const { stand, link, config } = await makeSeq({}, (op) => (op === 'bundle.activate'
    ? (refuse ? { re: 1, ok: false, error: 'bad regulator' } : { re: 1, ok: true }) : { re: 1, ok: true }));
  assert.equal(stand.syncDetail(stand.nodes[0]).refused, true);
  config.autosequences = [{ id: 'new', name: 'New', steps: [] }];
  const settled = stand.settleSync(500);
  stand.configStore.emit('reload', config, ['autosequences']);
  const out = await settled;
  assert.equal(out[0].state, 'differs');
  assert.equal(out[0].refused, true);
  assert.equal(link.requests.filter((r) => r.op === 'bundle.activate').length, 2);
  refuse = false;
  stand.configStore.emit('reload', config, ['autosequences']);
  const ok = await stand.settleSync(500);
  assert.equal(ok[0].state, 'in-sync');
});

test('the COPV press tool is an adapter over the copv_press script sequence', async () => {
  const config = makeConfig({
    valves: [
      { id: 'V1', name: 'Valve One', channel: 1, safeState: 'closed', requiresArm: true },
      { id: 'GN2-VENT', name: 'Vent', channel: 3, safeState: 'open', requiresArm: false },
      { id: 'ISO', name: 'Iso', channel: 4, safeState: 'closed', requiresArm: true },
    ],
    gn2Press: { id: 'gn2Press', name: 'GN2', sensor: 'P1', valve: 'V1', isolationValve: 'ISO', setpoint: 100, deadband: 10, overpressure: 900 },
  });
  const link = new FakeLink('gse', SEQ);
  link.handler = (op) => (op === 'seq.list'
    ? { re: 1, ok: true, sequences: [{ id: 'copv_press', label: 'COPV press', source: 'script', confirm: true }] } : { re: 1, ok: true });
  const stand = new RemoteStandController(fakeStore(config), [{ id: 'gse', host: 'h', port: 1, link }], os.tmpdir(), { station: 'lap' });
  await stand.start();
  stand.clock?.stop();
  await new Promise((r) => setImmediate(r));
  const gn2Block = { enabled: true, active: false, setpoint: 100, deadband: 10, phase: 'holding', value: 90, sensor: 'P1', enabledAt: 499, openedAt: null, cycles: 0 };
  link.emit('telemetry', frame({
    seq: 2, blocks: { gn2Press: gn2Block }, vars: { copv_target: 500, copv_step: 1, copv_steps: 3 },
    valves: { V1: { state: 'closed', at: 490, src: 'init' }, 'GN2-VENT': { state: 'closed', at: 490, src: 'init' }, ISO: { state: 'open', at: 490, src: 'init' } },
    sequence: seqFrame({ id: 'copv_press', name: 'COPV press', source: 'script', hold: { label: 'Proceed to 500 psi?', waited: 2, timeout: 0, kind: 'point', token: 'h1' } }),
  }));
  const ps = stand.snapshot().pressStep;
  assert.equal(ps.available, true);
  assert.equal(ps.script, true);
  assert.equal(ps.running, true);
  assert.equal(ps.hold.token, 'h1');
  assert.equal(ps.target, 500);
  assert.equal(ps.steps, 3);
  // start() at a hold point answers it
  assert.equal((await stand.pressStep.start({}, 'operator')).ok, true);
  assert.deepEqual(link.requests.filter((r) => r.op === 'seq.proceed').at(-1).args, { token: 'h1' });
  // stop(): sequence halted, loop off, isolation valve shut: all the safe direction
  await stand.pressStep.stop('stop', 'operator');
  const ops = link.requests.map((r) => r.op);
  assert.ok(ops.includes('seq.stop'));
  assert.deepEqual(link.requests.filter((r) => r.op === 'block.set').at(-1).args, { id: 'gn2Press', enabled: false });
  assert.deepEqual(link.requests.filter((r) => r.op === 'valve.set').at(-1).args, { valve: 'ISO', state: 'closed' });
  // vent opens GN2-VENT after stopping
  await stand.pressStep.vent('operator');
  assert.deepEqual(link.requests.filter((r) => r.op === 'valve.set').at(-1).args, { valve: 'GN2-VENT', state: 'open' });
  await stand.shutdown();
});

// ---------------------------------------------------------------- wiring ----

test('a wiring source puts the wiring in the bundle, in the hash, and a wiring change is re-sent', async () => {
  const config = makeConfig();
  const link = new FakeLink('gse', FULL);
  let wiring = { chassis: 'cRIO1', modules: [], sensors: { P1: { module: 'pt', channel: 0 } }, valves: {}, armLine: null };
  const stand = new RemoteStandController(fakeStore(config), [{ id: 'gse', host: 'h', port: 1, link }], os.tmpdir(),
    { station: 'lap', wiring: () => wiring });
  await stand.start();
  stand.clock?.stop();

  const first = link.requests.find((r) => r.op === 'bundle.activate');
  assert.ok(first, 'the bundle was sent on connect');
  assert.deepEqual(JSON.parse(first.args.text).wiring, wiring);
  const hashBefore = stand.bundleFor(stand.nodes[0]).hash;

  link.requests.length = 0;
  wiring = { ...wiring, armLine: 4 };
  assert.notEqual(stand.bundleFor(stand.nodes[0]).hash, hashBefore, 'the wiring is part of the hash');
  await stand.wiringChanged();
  const resent = link.requests.find((r) => r.op === 'bundle.activate');
  assert.ok(resent, 'a wiring change is a new bundle');
  assert.equal(JSON.parse(resent.args.text).wiring.armLine, 4);
});

test('no wiring source (crio-sim, legacy) means a bundle with no wiring key, byte for byte as before', async () => {
  const { stand } = await make({}, FULL);
  const b = stand.bundleFor(stand.nodes[0]);
  assert.equal(Object.keys(JSON.parse(b.text)).join(), 'stand,scripts');
  assert.equal(b.wiring, null);
});
