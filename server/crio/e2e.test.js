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
  t.after(() => fs.rmSync(recDir, { recursive: true, force: true }));

  const plant = new PlantServer({ config: cfg, rateHz: 100 });
  const plantPort = await plant.start();
  t.after(() => plant.close());

  const stderr = [];
  const local = await startLocalController({
    root, node: 'gse', scanHz: 100, telemetryHz: 50, plant: `127.0.0.1:${plantPort}`,
    standName: cfg.meta.standName, onLine: (l) => stderr.push(l),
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
  assert.deepEqual(snap0.driver.devices[0].caps, ['valves', 'arm', 'sim']);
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

  // Phase 2+ is refused, not faked.
  assert.match((await stand.abort('x')).error, /not available/);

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
