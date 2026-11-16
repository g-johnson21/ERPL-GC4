/**
 * Tests for the plant server, driven the way the Python controller drives it.
 *
 *   node --test server/crio/plant-server.test.js
 *
 * Run against the REAL stand configs, like the simulator tests, so a valve or
 * sensor renamed in a config shows up here.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';

import { PlantServer } from './plant-server.js';
import { SimulatorDriver } from '../hal/simulator.js';
import { MoeSimulatorDriver } from '../hal/sim-moe.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const load = (name) => JSON.parse(fs.readFileSync(path.join(root, 'config', name), 'utf8'));
const draco = load('stand.json');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(cond, ms = 2000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (cond()) return true; await sleep(5); }
  return cond();
}

async function startPlant(t, config = draco, opts = {}) {
  const plant = new PlantServer({ config, rateHz: 100, ...opts });
  await plant.start();
  t.after(() => plant.close());
  return plant;
}

/** A controller-side client: line-buffered, with every message kept. */
async function connect(t, plant) {
  const sock = net.createConnection({ host: '127.0.0.1', port: plant.port });
  sock.setEncoding('utf8');
  const c = { sock, msgs: [], closed: false };
  let buf = '';
  sock.on('data', (d) => {
    buf += d;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) { c.msgs.push(JSON.parse(buf.slice(0, nl))); buf = buf.slice(nl + 1); }
  });
  sock.on('close', () => { c.closed = true; });
  sock.on('error', () => {});
  c.send = (o) => sock.write(JSON.stringify(o) + '\n');
  c.reply = async (id) => { await until(() => c.msgs.some((m) => m.re === id)); return c.msgs.find((m) => m.re === id); };
  t.after(() => sock.destroy());
  await once(sock, 'connect');
  return c;
}

test('hello returns the valve and sensor tables the controller sets itself up from', async (t) => {
  const plant = await startPlant(t);
  const c = await connect(t, plant);
  c.send({ op: 'hello', id: 1, args: { node: 'gse' } });
  const r = await c.reply(1);
  assert.equal(r.ok, true);
  assert.equal(r.result.model, 'draco');
  assert.deepEqual(r.result.sensors, draco.sensors.map((s) => s.id));
  assert.equal(r.result.valves.length, draco.valves.length);
  const press = r.result.valves.find((v) => v.id === 'SV-LOXBB');
  assert.deepEqual(press, { id: 'SV-LOXBB', safeState: 'closed', requiresArm: true, momentary: false, momentaryMs: 1000, normallyOpen: false });
  const vent = r.result.valves.find((v) => v.id === 'SV-LOXV');
  assert.equal(vent.safeState, 'open');
});

test('requireArmToActuate=false in the stand config reaches the controller as requiresArm=false', async (t) => {
  const cfg = structuredClone(draco);
  cfg.safety.requireArmToActuate = false;
  const plant = await startPlant(t, cfg);
  const c = await connect(t, plant);
  c.send({ op: 'hello', id: 1, args: {} });
  const r = await c.reply(1);
  assert.ok(r.result.valves.every((v) => v.requiresArm === false));
});

test('readings stream at the plant rate, for every sensor, with the simulator controls attached', async (t) => {
  const plant = await startPlant(t);
  const c = await connect(t, plant);
  c.send({ op: 'hello', id: 1, args: {} });
  await c.reply(1);
  await sleep(300);
  const frames = c.msgs.filter((m) => m.ev === 'readings');
  assert.ok(frames.length >= 10, `only ${frames.length} readings frames in 300 ms`);
  const f = frames.at(-1);
  assert.deepEqual(Object.keys(f.readings).sort(), draco.sensors.map((s) => s.id).sort());
  assert.ok(Number.isFinite(f.readings.PT1));
  assert.ok(f.sim.manual && f.sim.regulators);
  assert.ok(f.t > frames[0].t);
});

test('a valve image drives the physics, and only valves that changed are touched', async (t) => {
  const plant = await startPlant(t);
  const calls = [];
  const real = plant.driver.setValve.bind(plant.driver);
  plant.driver.setValve = (valve, state) => { calls.push([valve.id, state]); real(valve, state); };
  const c = await connect(t, plant);
  c.send({ op: 'hello', id: 1, args: {} });
  await c.reply(1);

  c.send({ op: 'valves', args: { valves: { 'SV-LOXBB': 'open' } } });
  await until(() => plant.driver.valveState.get('SV-LOXBB') === 'open');
  assert.equal(plant.driver.valveState.get('SV-LOXBB'), 'open');
  c.send({ op: 'valves', args: { valves: { 'SV-LOXBB': 'open', 'SV-FBB': 'closed' } } });
  c.send({ op: 'valves', args: { valves: { 'SV-LOXBB': 'open', 'NOPE': 'open', 'SV-FV': 'bogus' } } });
  await sleep(50);
  assert.deepEqual(calls, [['SV-LOXBB', 'open']]);
});

test("with the ARM relay open the plant applies every valve's de-energized state, whatever the image says", async (t) => {
  const plant = await startPlant(t);
  const c = await connect(t, plant);
  c.send({ op: 'hello', id: 1, args: {} });
  await c.reply(1);
  const normallyOpen = draco.valves.find((v) => v.normallyOpen);
  assert.ok(normallyOpen, 'the Draco config has a normally-open vent');

  c.send({ op: 'valves', args: { valves: { 'SV-LOXBB': 'open', [normallyOpen.id]: 'closed' }, arm: true } });
  await until(() => plant.driver.valveState.get('SV-LOXBB') === 'open');
  assert.equal(plant.driver.valveState.get(normallyOpen.id), 'closed');

  // The relay opens: the image still says energized, the plant ignores it.
  c.send({ op: 'valves', args: { valves: { 'SV-LOXBB': 'open', [normallyOpen.id]: 'closed' }, arm: false } });
  await until(() => plant.driver.valveState.get('SV-LOXBB') === 'closed');
  assert.equal(plant.driver.valveState.get('SV-LOXBB'), 'closed', 'a normally-closed valve falls shut');
  assert.equal(plant.driver.valveState.get(normallyOpen.id), 'open', 'a normally-open valve falls open');

  // Power back: the image is taken up again.
  c.send({ op: 'valves', args: { valves: { 'SV-LOXBB': 'open', [normallyOpen.id]: 'closed' }, arm: true } });
  await until(() => plant.driver.valveState.get('SV-LOXBB') === 'open');
  assert.equal(plant.driver.valveState.get(normallyOpen.id), 'closed');
});

test('sim.set works the hand valves and regulators, and refuses nonsense', async (t) => {
  const plant = await startPlant(t);
  const c = await connect(t, plant);
  c.send({ op: 'hello', id: 1, args: {} });
  await c.reply(1);
  c.send({ op: 'sim.set', id: 2, args: { id: 'B2', state: 'open' } });
  const ok = await c.reply(2);
  assert.equal(ok.ok, true);
  assert.equal(ok.state, 'open');
  assert.equal(plant.driver.simControls().manual.B2.state, 'open');
  c.send({ op: 'sim.set', id: 3, args: { id: 'R1', psi: 150 } });
  assert.equal((await c.reply(3)).psi, 150);
  c.send({ op: 'sim.set', id: 4, args: { id: 'NOPE', state: 'open' } });
  assert.equal((await c.reply(4)).ok, false);
  c.send({ op: 'frobnicate', id: 5 });
  assert.equal((await c.reply(5)).ok, false);
});

test('when the controller disconnects every valve is driven to its safe state', async (t) => {
  const events = [];
  const plant = await startPlant(t, draco, { onEvent: (m) => events.push(m) });
  const c = await connect(t, plant);
  c.send({ op: 'hello', id: 1, args: {} });
  await c.reply(1);
  c.send({ op: 'valves', args: { valves: { 'SV-LOXBB': 'open', 'SV-LOXV': 'closed' } } });
  await until(() => plant.driver.valveState.get('SV-LOXBB') === 'open' && plant.driver.valveState.get('SV-LOXV') === 'closed');
  c.sock.destroy();
  await until(() => plant.driver.valveState.get('SV-LOXBB') === 'closed' && plant.driver.valveState.get('SV-LOXV') === 'open');
  assert.equal(plant.driver.valveState.get('SV-LOXBB'), 'closed');
  assert.equal(plant.driver.valveState.get('SV-LOXV'), 'open');
  assert.ok(events.some((m) => /safe state/.test(m)));
});

test('a second controller is refused while one is attached, and can attach after it leaves', async (t) => {
  const plant = await startPlant(t);
  const a = await connect(t, plant);
  a.send({ op: 'hello', id: 1, args: {} });
  await a.reply(1);
  const b = await connect(t, plant);
  await until(() => b.closed);
  assert.equal(b.msgs[0].ok, false);
  a.sock.destroy();
  await until(() => plant.client === null);
  const c = await connect(t, plant);
  c.send({ op: 'hello', id: 1, args: {} });
  assert.equal((await c.reply(1)).ok, true);
});

test('meta.simModel picks the physics: draco by default, moe when the config says so', async (t) => {
  const d = await startPlant(t, draco);
  assert.ok(d.driver instanceof SimulatorDriver);
  assert.ok(!(d.driver instanceof MoeSimulatorDriver));

  const moe = load('moe.json');
  const m = await startPlant(t, moe);
  assert.ok(m.driver instanceof MoeSimulatorDriver);
  const c = await connect(t, m);
  c.send({ op: 'hello', id: 1, args: {} });
  const r = await c.reply(1);
  assert.equal(r.result.model, 'moe');
  assert.equal(r.result.valves.length, moe.valves.length);

  assert.throws(() => new PlantServer({ config: { ...draco, meta: { ...draco.meta, simModel: 'nope' } } }), /Unknown simulator model/);
});

test('no readings are sent ahead of the hello reply (the controller would read one as a refused hello)', async (t) => {
  const plant = await startPlant(t);
  const c = await connect(t, plant);
  await sleep(300);                       // many plant ticks, and no hello yet
  assert.deepEqual(c.msgs, []);
  c.send({ op: 'hello', id: 1, args: {} });
  await c.reply(1);
  assert.equal(c.msgs[0].re, 1, 'the hello reply must be the first message');
  assert.ok(await until(() => c.msgs.some((m) => m.ev === 'readings')));
});

test('close() finishes even with a refused connection that nobody reads (it used to hang forever)', async () => {
  const plant = new PlantServer({ config: draco, rateHz: 100 });
  await plant.start();
  const a = net.createConnection({ host: '127.0.0.1', port: plant.port });
  a.on('error', () => {});
  a.write(JSON.stringify({ op: 'hello', id: 1, args: {} }) + '\n');
  await until(() => plant.client?.greeted);
  // A second controller is refused; this client never reads or closes.
  const b = net.createConnection({ host: '127.0.0.1', port: plant.port });
  b.on('error', () => {});
  b.pause();
  await once(b, 'connect');
  await sleep(100);
  const closed = await Promise.race([plant.close().then(() => true), sleep(2000).then(() => false)]);
  a.destroy();
  b.destroy();
  assert.equal(closed, true, 'plant.close() did not complete');
});
