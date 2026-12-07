/**
 * The hardware store on --driver=crio: it finds a file with a `crio` section,
 * validates it with the cRIO rules, and hands the controller the section with
 * its comments dropped. The legacy cDAQ file is never mistaken for it.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { HardwareStore, resolveHardwarePath } from './hardware-store.js';
import { checkHardwareStand } from './hal/index.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const load = (f) => JSON.parse(fs.readFileSync(path.join(root, 'config', f), 'utf8'));

function scratch(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-hw-'));
  fs.mkdirSync(path.join(dir, 'config'));
  for (const [name, doc] of Object.entries(files)) fs.writeFileSync(path.join(dir, 'config', name), JSON.stringify(doc));
  return dir;
}

test('the cRIO wiring is found by its section, never the cDAQ file, and the example is not picked up', () => {
  const dir = scratch({
    'hardware.json': load('hardware.json'),
    'hardware-crio.example.json': load('hardware-crio.example.json'),
  });
  try {
    assert.equal(resolveHardwarePath({ root: dir, standName: 'Draco', section: 'crio' }), null);
    assert.ok(resolveHardwarePath({ root: dir, standName: 'Draco' }).endsWith('hardware.json'), 'legacy lookup unchanged');
    fs.writeFileSync(path.join(dir, 'config', 'hardware-crio.json'), JSON.stringify(load('hardware-crio.example.json')));
    assert.ok(resolveHardwarePath({ root: dir, standName: 'Draco', section: 'crio' }).endsWith('hardware-crio.json'));
    assert.equal(resolveHardwarePath({ root: dir, standName: 'MOE', section: 'crio' }), null, 'another stand\'s wiring');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a crio store validates with the cRIO rules and resolves the section for the bundle', () => {
  const file = path.join(root, 'config', 'hardware-crio.example.json');
  const store = new HardwareStore(file, { kind: 'crio' });
  const cfg = load('stand.json');
  assert.deepEqual(store.validate(store.hardware, cfg), []);
  assert.ok(!JSON.stringify(store.crio).includes('_comment'));
  assert.equal(store.crio.modules.length, 7);
  const bad = structuredClone(store.hardware);
  bad.crio.valves['SV-FBB'].line = 99;
  assert.match(store.validate(bad, cfg)[0], /not an NI-9476 line/);
  // The legacy store on the same object is still the legacy rules and has no crio section.
  const legacy = new HardwareStore(path.join(root, 'config', 'hardware.json'));
  assert.equal(legacy.kind, 'legacy');
  assert.equal(legacy.crio, null);
});

test('one stand\'s cRIO wiring is refused for another stand, as the stand driver does', () => {
  const hw = load('hardware-crio.example.json');
  assert.doesNotThrow(() => checkHardwareStand(hw, 'Draco', 'config/hardware-crio.json'));
  assert.throws(() => checkHardwareStand(hw, 'MOE', 'config/hardware-crio.json'), /is for "Draco", but the stand config is "MOE"/);
});
