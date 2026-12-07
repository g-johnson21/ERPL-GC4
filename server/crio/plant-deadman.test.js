/**
 * The plant's answer to a dead controller (fault drill 5, docs/crio/fault-drills.md): the ARM relay OPENS and every
 * coil falls to its de-energized position, and a controller that attaches afterwards starts from there. Python is
 * not needed: the controller is a socket in this file.
 *
 *   node --test server/crio/plant-deadman.test.js
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';

import { PlantServer } from './plant-server.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(cond, ms = 2000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (cond()) return true; await sleep(5); }
  return cond();
}
async function attach(plant) {
  const sock = net.createConnection({ host: '127.0.0.1', port: plant.port });
  sock.on('error', () => {});
  await once(sock, 'connect');
  sock.write(JSON.stringify({ op: 'hello', id: 1, args: {} }) + '\n');
  await until(() => plant.client?.greeted);
  return sock;
}
const send = (sock, msg) => sock.write(JSON.stringify(msg) + '\n');

for (const file of ['stand.json', 'moe.json']) {
  test(`${file}: a controller that dies with every valve energized leaves the ARM relay open and every coil de-energized`, async (t) => {
    const cfg = JSON.parse(fs.readFileSync(path.join(root, 'config', file), 'utf8'));
    const plant = new PlantServer({ config: cfg, rateHz: 100 });
    await plant.start();
    t.after(() => plant.close());
    const sock = await attach(plant);
    t.after(() => sock.destroy());
    const rest = (v) => (v.normallyOpen ? 'open' : 'closed');
    const energized = (v) => (v.normallyOpen ? 'closed' : 'open');
    const image = Object.fromEntries(cfg.valves.map((v) => [v.id, energized(v)]));
    send(sock, { op: 'valves', args: { valves: image, arm: true } });
    assert.ok(await until(() => cfg.valves.every((v) => plant.driver.commanded.get(v.id) === energized(v))), 'valves never energized');
    assert.equal(plant.arm, true);

    sock.destroy();   // the controller process dies
    assert.ok(await until(() => plant.arm === false), 'the ARM relay stayed closed');
    for (const v of cfg.valves) {
      assert.equal(plant.driver.commanded.get(v.id), rest(v), `${v.id} coil still energized`);
      assert.equal(plant.driver.valveState.get(v.id), v.safeState, `${v.id} is not at its safe state`);
    }

    // The next controller finds it that way, and takes the relay and valves up again only when it says so.
    const next = await attach(plant);
    t.after(() => next.destroy());
    await sleep(200);
    assert.equal(plant.arm, false, 'a new controller found the relay closed');
    send(next, { op: 'valves', args: { valves: image, arm: false } });
    await sleep(100);
    assert.ok(cfg.valves.every((v) => plant.driver.commanded.get(v.id) === rest(v)), 'a new controller image energized coils with the relay open');
    send(next, { op: 'valves', args: { valves: image, arm: true } });
    assert.ok(await until(() => cfg.valves.every((v) => plant.driver.commanded.get(v.id) === energized(v))), 'the relay did not close when the controller said so');
  });
}
