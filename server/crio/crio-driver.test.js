/**
 * --driver=crio refuses a wiring file it cannot use, before it connects to
 * anything: no crio section, or another stand's. (The connected half is the
 * unit tests of remote-stand.js and the controller's own.)
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function run(hardwareFile) {
  return spawnSync(process.execPath, ['server/index.js', '--driver=crio', '--crio-host=127.0.0.1', '--crio-port=1',
    `--hardware-config=${hardwareFile}`, '--port=0', '--spectator-port=0', '--pin='],
  { cwd: root, encoding: 'utf8', timeout: 20000, windowsHide: true });
}

test('a wiring file with no crio section is refused with the way out', () => {
  const r = run('config/hardware.json');
  assert.notEqual(r.status, 0);
  assert.match(r.stderr + r.stdout, /has no "crio" section/);
  assert.match(r.stderr + r.stdout, /hardware-crio\.example\.json/);
});

test('another stand\'s cRIO wiring is refused', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-crio-'));
  try {
    const doc = JSON.parse(fs.readFileSync(path.join(root, 'config', 'hardware-crio.example.json'), 'utf8'));
    doc.stand = 'MOE';
    const file = path.join(dir, 'hardware-crio.json');
    fs.writeFileSync(file, JSON.stringify(doc));
    const r = run(file);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr + r.stdout, /is for "MOE", but the stand config is "Draco"/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a named wiring file that does not exist is an error, not a silent no-wiring start', () => {
  const r = run('config/nope.json');
  assert.notEqual(r.status, 0);
  assert.match(r.stderr + r.stdout, /does not exist/);
});
