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
import { ProgramStore } from './program-store.js';
import { findPython, startLocalController } from './local-controller.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const python = findPython();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(cond, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (cond()) return true; await sleep(10); }
  return cond();
}

test('valve round trip: browser-side call -> GC -> controller -> plant and back', { skip: python ? false : 'Python 3.8+ is not on PATH', timeout: 90000 }, async (t) => {
  // One ordered cleanup (startStack): a failure half way must not leave the plant waiting on a controller that is still running.
  const { stand, cfg, plant, local, recDir } = await startStack(t);

  // Sensor readings are live, and come from the plant's physics.
  assert.ok(await until(() => stand.snapshot().sensors.PT1.v !== null), 'no PT1 reading arrived');
  const snap0 = stand.snapshot();
  assert.equal(snap0.driver.devices[0].connected, true);
  // The plant backend zeroes channels and measures coil current; the black box needs a log dir.
  assert.deepEqual([...snap0.driver.devices[0].caps].sort(),
    ['abort', 'arm', 'blackbox', 'blocks', 'bundle', 'feedback', 'scripts', 'sequences', 'sim', 'tare', 'valves']);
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
  assert.equal(stand.snapshot().driver.devices[0].sync, 'in-sync');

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

  // ABORT: latched on the controller, regulators off, and the abort SEQUENCE runs (the bundle carries the autosequences).
  res = await stand.abort('e2e abort');
  assert.equal(res.ok, true, res.error);
  assert.equal(stand.snapshot().abort.active, true);
  assert.equal(stand.snapshot().abort.reason, 'e2e abort');
  assert.ok(await until(() => stand.snapshot().controllers['bb-ox'].enabled === false));
  assert.ok(await until(() => stand.snapshot().sequence.id === 'seq-abort'), 'the abort sequence did not start');
  assert.equal(stand.sequencer.active.cfg.id, 'seq-abort');
  // Its steps move the valves over time (the vents open 0.3 s in), not all at once.
  assert.ok(await until(() => stand.snapshot().valves['SV-LOXV'].state === 'open', 3000), 'the abort sequence never opened the LOX vent');
  assert.equal(stand.snapshot().valves['MV-LOX'].state, 'closed');
  assert.ok(await until(() => plant.driver.valveState.get('SV-LOXV') === 'open'));
  assert.ok(await until(() => !stand.snapshot().sequence.running, 9000), 'the abort sequence never finished');
  assert.ok(stand.events.some((e) => /SEQUENCE COMPLETE: ABORT/.test(e.message)));
  const unsafe = cfg.valves.find((v) => (v.abortState ?? v.safeState) === v.safeState && v.requiresArm);
  res = await stand.commandValve(unsafe.id, unsafe.safeState === 'open' ? 'closed' : 'open', { source: 'operator' });
  assert.match(res.error, /ABORT/);
  assert.match((await stand.setArmed(true, 'operator')).error, /ABORT/);
  res = await stand.clearAbort('operator');
  assert.equal(res.ok, true, res.error);
  assert.equal(stand.snapshot().abort.active, false);
  assert.equal(stand.snapshot().armed, false);
  // Disarming dropped the valve power: whatever the abort sequence left energized has fallen to its de-energized position.
  assert.ok(await until(() => cfg.valves.every((v) => stand.snapshot().valves[v.id].state === (v.normallyOpen ? 'open' : 'closed')), 3000),
    'valves did not fall to their de-energized state when the abort was cleared');

  // Sequences are real now: an unknown id is the controller's refusal, not a stub.
  assert.match((await stand.sequencer.start('seq-nope', 'operator')).error, /Unknown sequence/);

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
async function startStack(t, { scripts = {} } = {}) {
  const realLog = console.log;
  console.log = () => {};

  const recDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-e2e-'));
  // A copy of the real config with one short timeline sequence added, so a JSON sequence can be
  // run end to end in well under a second; the real one stays untouched.
  const cfgPath = path.join(recDir, 'stand.json');
  const raw = JSON.parse(fs.readFileSync(path.join(root, 'config', 'stand.json'), 'utf8'));
  raw.autosequences.push({
    id: 'seq-e2e', name: 'E2E timeline', abbrev: 'E2E', style: 'normal', requiresArm: true, confirm: false, hidden: true, duration: 0.8,
    abortConditions: [],
    steps: [
      { t: 0, action: 'log', message: 'e2e timeline start' },
      { t: 0.2, action: 'valve', target: 'SV-LOXPURGE', state: 'open' },
      { t: 0.6, action: 'valve', target: 'SV-LOXPURGE', state: 'closed' },
    ],
  });
  fs.writeFileSync(cfgPath, JSON.stringify(raw, null, 2));
  const configStore = new ConfigStore(cfgPath);
  const cfg = configStore.get();
  const logDir = path.join(recDir, 'blackbox');

  // A fixed copy of the Draco example (fixtures/draco-example.py, so edits to the real scripts/ cannot change this test) plus whatever the test adds, in a temp folder: the real scripts/ is never written.
  const scriptsDir = path.join(recDir, 'scripts');
  fs.mkdirSync(scriptsDir);
  fs.copyFileSync(path.join(root, 'server', 'crio', 'fixtures', 'draco-example.py'), path.join(scriptsDir, 'example.py'));
  for (const [name, text] of Object.entries(scripts)) fs.writeFileSync(path.join(scriptsDir, name), text);
  const programStore = new ProgramStore(scriptsDir, { debounceMs: 50 });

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
    { driverName: 'crio-sim', programStore, root },
  );
  await stand.start();
  cleanups.push(() => stand.shutdown());
  cleanups.push(() => programStore.close());
  cleanups.unshift(() => fs.rmSync(recDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  // In sync AND done: the sequence list the controller reports follows the activation by one request.
  assert.ok(await until(() => stand.snapshot().driver.devices[0].sync === 'in-sync' && !stand.nodes[0].syncing, 8000), 'the configuration never synced');
  return { stand, cfg, plant, local, logDir, recDir, scriptsDir, programStore };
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

// ------------------------------------------- sequences and scripts (phase 3) ----

const E2E_SCRIPT = [
  'from standscript import *',
  '',
  'e2e_wait = param(0.2, min=0.05, max=2, units="s")',
  '',
  '',
  '@sequence(label="E2E hold", requires_arm=True)',
  'def e2e_hold():',
  '    log("e2e hold: start")',
  '    open(SV_LOXPURGE)',
  '    hold_point("Proceed e2e?")',
  '    wait(e2e_wait)',
  '    close(SV_LOXPURGE)',
  '    log("e2e hold: done")',
  '',
].join('\n');

test('a JSON timeline sequence runs on the controller and completes; the shipped example script was accepted', { skip: python ? false : 'Python 3.8+ is not on PATH', timeout: 60000 }, async (t) => {
  const { stand, plant } = await startStack(t, { scripts: { 'e2e.py': E2E_SCRIPT } });
  const snap = () => stand.snapshot();
  // The example script that ships for Draco checked and is running (its sequences are in the list).
  assert.deepEqual(snap().scriptSequences.map((s) => s.id).sort(), ['e2e_hold', 'ox_lead_check', 'purge_both']);
  assert.ok(Object.keys(snap().program.rules).some((k) => k.startsWith('trip:')), 'the example trips are running');
  assert.equal(snap().program.params.purge_time, 5);

  assert.match((await stand.sequencer.start('seq-e2e', 'operator')).error, /ARMED/, 'requires ARM, said by the controller');
  assert.equal((await stand.setArmed(true, 'operator')).ok, true);
  const res = await stand.sequencer.start('seq-e2e', 'operator');
  assert.equal(res.ok, true, res.error);
  assert.ok(await until(() => snap().sequence.running && snap().sequence.id === 'seq-e2e', 3000), 'never reported running');
  assert.equal(snap().sequence.source, 'timeline');
  assert.equal(stand.sequencer.running, true);
  assert.ok(await until(() => plant.driver.valveState.get('SV-LOXPURGE') === 'open', 3000), 'the timeline never opened the valve');
  assert.match((await stand.sequencer.start('seq-hotfire', 'operator')).error, /already running/);
  assert.ok(await until(() => !snap().sequence.running, 5000), 'the timeline never completed');
  assert.ok(await until(() => plant.driver.valveState.get('SV-LOXPURGE') === 'closed', 3000));
  assert.ok(stand.events.some((e) => /SEQUENCE COMPLETE: E2E timeline/.test(e.message)));
  assert.equal(stand.sequencer.running, false);
  assert.equal((await stand.setArmed(false, 'operator')).ok, true);
});

test('a script sequence stops at its hold point, a stale token releases nothing, and Proceed continues it; ABORT then runs the abort sequence', { skip: python ? false : 'Python 3.8+ is not on PATH', timeout: 60000 }, async (t) => {
  const { stand, plant } = await startStack(t, { scripts: { 'e2e.py': E2E_SCRIPT } });
  const snap = () => stand.snapshot();
  assert.equal((await stand.setArmed(true, 'operator')).ok, true);
  let res = await stand.sequencer.start('e2e_hold', 'operator');
  assert.equal(res.ok, true, res.error);
  assert.ok(await until(() => snap().sequence.hold?.kind === 'point', 3000), 'no hold point reported');
  const hold = snap().sequence.hold;
  assert.equal(hold.label, 'Proceed e2e?');
  assert.match(hold.token, /^h\d+$/);
  assert.equal(snap().sequence.source, 'script');
  assert.equal(snap().sequence.file, 'e2e.py');
  assert.ok(snap().sequence.line > 0);
  assert.match(snap().sequence.waiting, /hold_point/);
  assert.equal(snap().valves['SV-LOXPURGE'].state, 'open');
  await sleep(300);
  assert.equal(snap().sequence.running, true, 'it waits for the operator, however long');

  res = await stand.sequencer.proceed({ token: 'h999' }, 'operator');
  assert.equal(res.ok, false);
  assert.match(res.error, /stale/);
  assert.equal(snap().sequence.hold?.token, hold.token, 'the stale click released nothing');

  res = await stand.sequencer.proceed({ token: hold.token }, 'operator');
  assert.equal(res.ok, true, res.error);
  assert.ok(await until(() => !snap().sequence.running, 4000), 'the sequence did not finish after Proceed');
  assert.ok(await until(() => plant.driver.valveState.get('SV-LOXPURGE') === 'closed', 3000));
  assert.ok(stand.events.some((e) => /e2e hold: done/.test(e.message)));
  assert.match((await stand.sequencer.proceed({ token: hold.token }, 'operator')).error, /No sequence is running/);

  // A parameter is changed within its limits, and the controller refuses one outside them.
  assert.equal((await stand.setParam('e2e_wait', 0.1, 'operator')).ok, true);
  assert.ok(await until(() => snap().program.params.e2e_wait === 0.1));
  assert.equal((await stand.setParam('e2e_wait', 50, 'operator')).ok, false);

  // ABORT while a sequence waits at a hold point: it is halted and the abort sequence runs in its place.
  res = await stand.sequencer.start('e2e_hold', 'operator');
  assert.equal(res.ok, true, res.error);
  assert.ok(await until(() => snap().sequence.hold?.kind === 'point', 3000));
  res = await stand.abort('e2e abort', 'operator');
  assert.equal(res.ok, true, res.error);
  assert.ok(await until(() => snap().sequence.id === 'seq-abort', 3000), 'the abort sequence did not run');
  assert.ok(await until(() => stand.events.some((e) => /SEQUENCE START: ABORT/.test(e.message)), 3000));
  assert.ok(await until(() => !snap().sequence.running, 9000));
  assert.equal(snap().valves['SV-LOXV'].state, 'open', 'the abort sequence vents the LOX tank');
  assert.equal((await stand.clearAbort('operator')).ok, true);
});

test('a script that fails the check is refused with diagnostics, and the controller keeps its previous program', { skip: python ? false : 'Python 3.8+ is not on PATH', timeout: 60000 }, async (t) => {
  const { stand, scriptsDir } = await startStack(t, { scripts: { 'e2e.py': E2E_SCRIPT } });
  const snap = () => stand.snapshot();
  const hashBefore = stand.nodes[0].bundleHash;

  const broken = `${E2E_SCRIPT}\n@rule\ndef broken():\n    open(NOT_A_VALVE)\n`;
  const res = await stand.saveScript('e2e.py', broken, 'operator');
  assert.equal(res.ok, true, 'the file is saved: it is the controller that refuses it');
  assert.equal(fs.readFileSync(path.join(scriptsDir, 'e2e.py'), 'utf8'), broken);
  assert.equal(res.check.valid, false);
  assert.equal(res.check.via, 'controller');
  assert.match(res.check.diagnostics[0].message, /NOT_A_VALVE/);
  assert.equal(res.check.diagnostics[0].file, 'e2e.py');
  assert.ok(res.check.diagnostics[0].line > 0);
  assert.equal(res.sync[0].state, 'differs', JSON.stringify([res.sync, stand.nodes[0].bundleWanted, stand.nodes[0].bundleHash, stand.nodes[0].syncing, stand.nodes[0].deferred]));
  assert.equal(res.sync[0].refused, true);
  assert.equal(snap().driver.devices[0].sync, 'differs', 'the CONFIG DIFFERS chip stays');
  assert.equal(stand.nodes[0].bundleHash, hashBefore, 'the controller still runs the old program');
  assert.ok(snap().scriptSequences.some((s) => s.id === 'e2e_hold'), 'and its sequences are still there');
  assert.equal(stand.events.filter((e) => /refused the configuration/.test(e.message)).length, 1, 'one log line, however many diagnostics');
  assert.equal((await stand.setArmed(true, 'operator')).ok, true);
  assert.equal((await stand.sequencer.start('e2e_hold', 'operator')).ok, true, 'the previous program still runs');
  assert.ok(await until(() => snap().sequence.hold?.kind === 'point', 3000));
  // and while it runs, another save is refused
  assert.match((await stand.saveScript('e2e.py', E2E_SCRIPT, 'operator')).error, /sequence is running/);
  assert.equal((await stand.sequencer.stop('test', 'operator')).ok, true);
  assert.equal((await stand.setArmed(false, 'operator')).ok, true);

  // the fix goes in
  const fixed = await stand.saveScript('e2e.py', E2E_SCRIPT, 'operator');
  assert.equal(fixed.sync[0].state, 'in-sync');
  assert.equal(snap().driver.devices[0].sync, 'in-sync');
  assert.equal(stand.nodes[0].bundleHash, hashBefore, 'the original text is the original program again');
});

test('armed: a change to sequences only reaches the controller, anything else waits for a disarm and says so', { skip: python ? false : 'Python 3.8+ is not on PATH', timeout: 60000 }, async (t) => {
  const { stand, cfg } = await startStack(t, { scripts: { 'e2e.py': E2E_SCRIPT } });
  const snap = () => stand.snapshot();
  assert.equal((await stand.setArmed(true, 'operator')).ok, true);

  // a retimed JSON sequence is a sequences-only change
  const edited = structuredClone(cfg);
  edited.autosequences.find((s) => s.id === 'seq-e2e').steps[2].t = 0.7;
  stand.configStore.get().autosequences = edited.autosequences;
  stand.configStore.emit('reload', stand.configStore.get(), ['autosequences']);
  const out = await stand.settleSync(4000);
  assert.equal(out[0].state, 'in-sync', out[0].reason);

  // a new script file holding only a sequence is too
  const added = await stand.saveScript('more.py', 'from standscript import *\n\n\n@sequence(label="More", requires_arm=False)\ndef more():\n    wait(0.1)\n', 'operator');
  assert.equal(added.sync[0].state, 'in-sync', JSON.stringify(added.sync));
  assert.ok(snap().scriptSequences.some((s) => s.id === 'more'));
  assert.equal(snap().armed, true, 'a sequences-only activation does not disarm');

  // a new constant is not: refused armed as a deferral (not a verdict), taken once disarmed
  const constant = await stand.saveScript('more.py', 'from standscript import *\nK = 3\n\n\n@sequence(label="More", requires_arm=False)\ndef more():\n    wait(0.1)\n', 'operator');
  assert.equal(constant.sync[0].state, 'differs');
  assert.equal(constant.sync[0].refused, false);
  assert.match(constant.sync[0].reason, /ARMED|disarm/);
  assert.equal(snap().driver.devices[0].sync, 'differs');
  assert.equal((await stand.setArmed(false, 'operator')).ok, true);
  assert.ok(await until(() => snap().driver.devices[0].sync === 'in-sync', 4000), 'it did not go in when the stand was disarmed');
});
