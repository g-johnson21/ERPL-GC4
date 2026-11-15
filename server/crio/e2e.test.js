/**
 * End to end: the real Python controller, the real plant server and the real
 * link and RemoteStandController, with no mocks in between.
 *
 *   node --test server/crio/e2e.test.js
 *
 * Skips cleanly when Python 3.8+ is not on PATH (set GC_PYTHON to point at it).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { ConfigStore } from '../config-store.js';
import { PlantServer } from './plant-server.js';
import { RemoteStandController } from './remote-stand.js';
import { findPython, startLocalController } from './local-controller.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const python = findPython();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(cond, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (cond()) return true; await sleep(10); }
  return cond();
}

test('valve round trip: browser-side call -> GC -> controller -> plant and back', { skip: python ? false : 'Python 3.8+ is not on PATH', timeout: 60000 }, async (t) => {
  const realLog = console.log;
  console.log = () => {};
  t.after(() => { console.log = realLog; });

  const configStore = new ConfigStore(path.join(root, 'config', 'stand.json'));
  const cfg = configStore.get();
  const recDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-e2e-'));
  t.after(() => fs.rmSync(recDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const logDir = path.join(recDir, 'blackbox');

  const plant = new PlantServer({ config: cfg, rateHz: 100 });
  const plantPort = await plant.start();
  t.after(() => plant.close());

  const stderr = [];
  const local = await startLocalController({
    root, node: 'gse', scanHz: 100, telemetryHz: 50, plant: `127.0.0.1:${plantPort}`,
    standName: cfg.meta.standName, logDir, onLine: (l) => stderr.push(l),
  });
  t.after(() => local.stop());
  // A cancelled or crashed run must not leave the child behind (its stdin
  // closing also ends it, but do not rely on that alone).
  process.once('exit', local.kill);

  const stand = new RemoteStandController(
    configStore,
    [{ id: 'gse', kind: 'crio', host: local.host, port: local.port }],
    recDir,
    { driverName: 'crio-sim' },
  );
  await stand.start();
  t.after(() => stand.shutdown());

  // Sensor readings are live, and come from the plant's physics.
  assert.ok(await until(() => stand.snapshot().sensors.PT1.v !== null), 'no PT1 reading arrived');
  const snap0 = stand.snapshot();
  assert.equal(snap0.driver.devices[0].connected, true);
  // The plant backend zeroes channels and measures coil current; the black box needs a log dir.
  assert.deepEqual([...snap0.driver.devices[0].caps].sort(),
    ['abort', 'arm', 'blackbox', 'blocks', 'bundle', 'feedback', 'sim', 'tare', 'valves']);
  assert.ok(await until(() => stand.snapshot().driver.devices[0].scan), 'no scan stats in telemetry');
  const scan = stand.snapshot().driver.devices[0].scan;
  assert.equal(scan.hz, 100);
  assert.ok(scan.periodMs > 5 && scan.periodMs < 20, `period ${scan.periodMs} ms`);

  // The controller's gate refuses a non-safe move while disarmed.
  let res = await stand.commandValve('SV-LOXBB', 'open', { source: 'operator' });
  assert.equal(res.ok, false);
  assert.match(res.error, /ARMED/);
  assert.equal(plant.driver.valveState.get('SV-LOXBB'), 'closed');

  // ARM, then the valve click: GC -> controller (gate, scan, outputs) -> plant.
  res = await stand.setArmed(true, 'operator');
  assert.equal(res.ok, true);
  assert.equal(stand.snapshot().armed, true);
  res = await stand.commandValve('SV-LOXBB', 'open', { source: 'operator' });
  assert.equal(res.ok, true, res.error);
  assert.equal(stand.snapshot().valves['SV-LOXBB'].state, 'open');
  assert.match(stand.snapshot().valves['SV-LOXBB'].source, /^operator@/);
  assert.ok(await until(() => plant.driver.valveState.get('SV-LOXBB') === 'open'), 'the plant never saw the valve open');

  // And the new state is what telemetry says, not just the reply.
  await sleep(150);
  assert.equal(stand.snapshot().valves['SV-LOXBB'].state, 'open');
  assert.ok(stand.events.some((e) => /SV-LOXBB -> OPEN/.test(e.message)), 'the controller\'s log line did not reach the event log');

  // The simulator's hand valves work through sim.set.
  res = await stand.simCommand({ id: 'B2', state: 'open' }, 'operator');
  assert.equal(res.ok, true);
  assert.equal(plant.driver.simControls().manual.B2.state, 'open');

  // SAFE ALL: every valve to its safe state, on the controller and in the plant.
  await stand.safeAll('operator');
  assert.equal(stand.snapshot().valves['SV-LOXBB'].state, 'closed');
  assert.ok(await until(() => plant.driver.valveState.get('SV-LOXBB') === 'closed'));
  for (const v of cfg.valves) assert.equal(stand.snapshot().valves[v.id].state, v.safeState, v.id);

  // The controller took this stand's configuration, and says it is running it.
  assert.ok(await until(() => stand.snapshot().driver.devices[0].sync === 'in-sync'), 'the configuration never synced');

  // A regulator runs on the controller: GC only asks. Its valve is then the
  // regulator's, and a hand OPEN is refused by the controller's gate.
  res = await stand.bangbang.set('bb-ox', { enabled: true }, 'operator');
  assert.equal(res.ok, true, res.error);
  assert.ok(await until(() => stand.snapshot().controllers['bb-ox'].enabled), 'bb-ox never reported enabled');
  assert.equal(stand.snapshot().valves['SV-LOXBB'].bb, 'bb-ox');
  assert.ok(await until(() => plant.driver.valveState.get('SV-LOXBB') === 'open'), 'the regulator never opened its valve');
  assert.equal(stand.snapshot().controllers['bb-ox'].board.state, 'SUS');
  // The safe direction is always allowed, and takes the valve from the loop.
  res = await stand.commandValve('SV-LOXBB', 'closed', { source: 'operator' });
  assert.equal(res.ok, true, res.error);
  assert.ok(await until(() => stand.snapshot().controllers['bb-ox'].enabled === false));
  res = await stand.bangbang.set('bb-ox', { enabled: true }, 'operator');
  assert.equal(res.ok, true, res.error);

  // ABORT: latched on the controller, regulators off, every valve to its abort state.
  res = await stand.abort('e2e abort');
  assert.equal(res.ok, true, res.error);
  assert.equal(stand.snapshot().abort.active, true);
  assert.equal(stand.snapshot().abort.reason, 'e2e abort');
  assert.ok(await until(() => stand.snapshot().controllers['bb-ox'].enabled === false));
  for (const v of cfg.valves) assert.equal(stand.snapshot().valves[v.id].state, v.abortState ?? v.safeState, v.id);
  const unsafe = cfg.valves.find((v) => (v.abortState ?? v.safeState) === v.safeState);
  res = await stand.commandValve(unsafe.id, unsafe.safeState === 'open' ? 'closed' : 'open', { source: 'operator' });
  assert.match(res.error, /ABORT/);
  assert.match((await stand.setArmed(true, 'operator')).error, /ABORT/);
  res = await stand.clearAbort('operator');
  assert.equal(res.ok, true, res.error);
  assert.equal(stand.snapshot().abort.active, false);
  assert.equal(stand.snapshot().armed, false);

  // Later phases are still refused, not faked.
  assert.match((await stand.sequencer.start('seq-abort', 'operator')).error, /not available/);

  // A recording from this telemetry is a CSV with rows.
  const started = stand.recorder.start('e2e');
  assert.equal(started.ok, true);
  await sleep(400);
  const stream = stand.recorder.stream;
  assert.equal(stand.recorder.stop('test').ok, true);
  await new Promise((r) => stream.once('close', r));
  const lines = fs.readFileSync(path.join(recDir, cfg.recording.directory, started.file), 'utf8').trim().split('\n');
  assert.ok(lines.length > 5, `only ${lines.length} lines in the CSV`);
  assert.match(lines[0], /^timestamp,elapsed_s,PT1 /);

  // Shut down: SAFE ALL and DISARM first, then the child goes.
  await stand.shutdown();
  await local.stop();
  assert.notEqual(local.child.exitCode ?? local.child.signalCode, null, 'the controller process is still running');
});

test('the controller exits by itself when GC goes away (stdin closes)', { skip: python ? false : 'Python 3.8+ is not on PATH', timeout: 20000 }, async () => {
  const local = await startLocalController({ root, io: 'null', scanHz: 50 });
  process.once('exit', local.kill);
  assert.equal(local.child.exitCode, null);
  local.child.stdin.end();
  assert.ok(await until(() => local.child.exitCode !== null, 4000), 'controller outlived its parent');
  assert.equal(local.child.exitCode, 0);
});

/**
 * The plant server, the controller and the stand, wired as `--driver=crio-sim`
 * wires them. One cleanup, in order, each step guarded: the controller holds its
 * black-box file open, and on Windows the directory cannot be removed until the
 * process is gone. A failing step must not leave the child or the plant running,
 * or the test process never exits.
 */
async function startStack(t) {
  const realLog = console.log;
  console.log = () => {};

  const configStore = new ConfigStore(path.join(root, 'config', 'stand.json'));
  const cfg = configStore.get();
  const recDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-e2e-'));
  const logDir = path.join(recDir, 'blackbox');
  const cleanups = [];
  t.after(async () => {
    for (const fn of cleanups.reverse()) { try { await fn(); } catch { /* keep going */ } }
    console.log = realLog;
  });

  const plant = new PlantServer({ config: cfg, rateHz: 100 });
  const plantPort = await plant.start();
  cleanups.push(() => plant.close());

  const local = await startLocalController({
    root, node: 'gse', scanHz: 100, telemetryHz: 50, plant: `127.0.0.1:${plantPort}`,
    standName: cfg.meta.standName, logDir, onLine: () => {},
  });
  process.once('exit', local.kill);
  cleanups.push(() => local.stop());

  const stand = new RemoteStandController(
    configStore,
    [{ id: 'gse', kind: 'crio', host: local.host, port: local.port }],
    recDir,
    { driverName: 'crio-sim' },
  );
  await stand.start();
  cleanups.push(() => stand.shutdown());
  cleanups.unshift(() => fs.rmSync(recDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  assert.ok(await until(() => stand.snapshot().driver.devices[0].sync === 'in-sync'), 'the configuration never synced');
  return { stand, cfg, plant, local, logDir };
}

test('tare, the GOX purge loop, a feedback fault and the black box, through the stand', { skip: python ? false : 'Python 3.8+ is not on PATH', timeout: 60000 }, async (t) => {
  const { stand, cfg, plant, logDir } = await startStack(t);
  const snap = () => stand.snapshot();

  // --- tare: a transducer reads ~0 afterwards, and the zero can be cleared ---
  const zeroable = () => cfg.sensors.find((s) => s.kind === 'pressure' && Math.abs(snap().sensors[s.id]?.v ?? 0) > 5 && 'tare' in snap().sensors[s.id]);
  assert.ok(await until(zeroable), 'no pressure channel with a reading to zero');
  const pt = zeroable();
  const before = snap().sensors[pt.id].v;
  let res = await stand.tare({ sensors: [pt.id] }, 'operator');
  assert.equal(res.ok, true, res.error);
  assert.deepEqual(res.tared, [pt.id]);
  assert.ok(await until(() => Math.abs(snap().sensors[pt.id].v) < Math.abs(before) * 0.2 + 0.5), `${pt.id} still reads ${snap().sensors[pt.id].v}`);
  assert.ok(Math.abs(snap().sensors[pt.id].tare) > 5, 'the offset is not in the snapshot');
  assert.ok(stand.events.some((e) => /\*\*\* TARE \*\*\*/.test(e.message)), 'the TARE line of the controller did not reach the log');
  assert.match((await stand.tare({ sensors: ['NOPE'] })).error, /Unknown sensor/);
  res = await stand.tare({ sensors: [pt.id], clear: true }, 'operator');
  assert.equal(res.ok, true, res.error);
  assert.ok(await until(() => snap().sensors[pt.id].tare === 0 && Math.abs(snap().sensors[pt.id].v - before) < Math.abs(before) * 0.5 + 1));
  res = await stand.tare({ kind: 'pressure' }, 'operator');
  assert.equal(res.ok, true, res.error);
  assert.ok(res.tared.length > 3, 'tare by kind zeroed too few channels');
  await stand.tare({ kind: 'pressure', clear: true }, 'operator');

  // --- arm: the black box starts with it ---
  res = await stand.setArmed(true, 'operator');
  assert.equal(res.ok, true, res.error);

  // --- the GOX purge loop: GC asks, the controller regulates, the plant moves ---
  assert.equal(snap().goxPurge.available, true, 'the purge block was not created from the bundle');
  const gox = { openAt: -1000, closeAt: -2000, maxOpenMs: 5000, dwellMs: 100 };
  res = await stand.goxPurge.set({ enable: true, ...gox }, 'operator');
  assert.equal(res.ok, true, res.error);
  assert.ok(await until(() => snap().goxPurge.enabled), 'the loop never reported enabled');
  assert.deepEqual(snap().goxPurge.settings, gox);
  assert.ok(await until(() => plant.driver.valveState.get('SV-GOX-PURGE') === 'open'), 'the loop never opened its valve');
  res = await stand.goxPurge.set({ enable: false }, 'operator');
  assert.equal(res.ok, true, res.error);
  assert.ok(await until(() => !snap().goxPurge.enabled && snap().valves['SV-GOX-PURGE'].state === 'closed'));
  assert.match(snap().goxPurge.lastOff.reason, /turned off/);
  assert.ok(await until(() => plant.driver.valveState.get('SV-GOX-PURGE') === 'closed'));
  // The limits of the controller come back as errors, not as a changed loop.
  assert.match((await stand.goxPurge.set({ openAt: 5, closeAt: 10, maxOpenMs: 1000, dwellMs: 0 })).error, /must be above/);

  // --- a feedback fault, drilled with sim.feedback ---
  const valve = cfg.valves.find((v) => v.id === 'SV-LOXBB');
  res = await stand.commandValve(valve.id, 'open', { source: 'operator' });
  assert.equal(res.ok, true, res.error);
  assert.ok(await until(() => snap().valves[valve.id].dc?.energized === true), 'no coil current reached the snapshot');
  assert.equal(snap().valves[valve.id].dc.id, `DC${valve.channel}`);
  assert.equal(snap().valves[valve.id].dc.fault, undefined);
  res = await stand.simCommand({ id: valve.id, amps: 0 });
  assert.equal(res.ok, true, res.error);
  assert.ok(await until(() => snap().valves[valve.id].dc?.fault, 6000), 'the feedback fault never appeared');
  assert.match(snap().valves[valve.id].dc.fault, /commanded ENERGIZED/);
  assert.equal(snap().abort.active, false, 'a feedback fault must not abort unless the config says trip');
  assert.ok(stand.events.some((e) => /FEEDBACK FAULT/.test(e.message)));
  res = await stand.simCommand({ id: valve.id, amps: null });
  assert.equal(res.ok, true, res.error);
  assert.ok(await until(() => !snap().valves[valve.id].dc?.fault, 6000), 'the fault never cleared');
  assert.equal((await stand.simCommand({ id: 'NOPE', amps: 1 })).ok, false);
  await stand.safeAll('operator');

  // --- the black box: a file is there from the armed period, and it downloads ---
  const listed = await stand.listLogs();
  assert.equal(listed.nodes.length, 1);
  assert.equal(listed.nodes[0].node, 'gse');
  assert.equal(listed.nodes[0].files.length, 1, 'one armed period, one file');
  const file = listed.nodes[0].files[0];
  assert.match(file.name, /^bb_\d{8}_\d{6}\.csv$/);
  assert.equal(file.open, true);
  assert.ok(fs.existsSync(path.join(logDir, file.name)));
  // The writer flushes twice a second, so the last events are read back once they land.
  const download = async () => {
    const chunks = [];
    for await (const c of stand.streamLog('gse', file.name)) chunks.push(c);
    return Buffer.concat(chunks).toString('utf8');
  };
  let csv = await download();
  for (let i = 0; i < 20 && !/SAFE STATE/.test(csv); i++) { await sleep(100); csv = await download(); }
  const lines = csv.trim().split('\n');
  assert.match(lines[0], /^t,time,armed,abort,/);
  assert.ok(lines[0].split(',').includes('SV-GOX-PURGE'));
  assert.ok(lines.length > 50, `only ${lines.length} rows in the black box after the armed period`);
  assert.match(csv, /SV-GOX-PURGE -> OPEN/);
  assert.match(csv, /\*\*\* VALVE FEEDBACK FAULT \*\*\*/);
  await assert.rejects(stand.streamLog('gse', 'bb_19990101_000000.csv').next(), (e) => e.status === 404);

  assert.equal((await stand.setArmed(false, 'operator')).ok, true);
});
