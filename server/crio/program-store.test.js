/**
 * Tests for the StandScript file store: read, save with a backup, the folder
 * watch's debounce, and the editor stub. Temp directories only.
 *
 *   node --test server/crio/program-store.test.js
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { ProgramStore, buildStub, scriptsDirFor, validScriptName, STUB_NAME } from './program-store.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'gc-ps-'));
const rm = (d) => fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('the folder is scripts/<stand lowercased>, unless overridden', () => {
  assert.equal(scriptsDirFor({ root: '/r', standName: 'Draco' }), path.join('/r', 'scripts', 'draco'));
  assert.equal(scriptsDirFor({ root: '/r', standName: 'MOE v2' }), path.join('/r', 'scripts', 'moe-v2'));
  assert.equal(scriptsDirFor({ root: path.resolve('/r'), standName: 'Draco', override: 'elsewhere' }), path.resolve('/r', 'elsewhere'));
});

test('only bare .py names are scripts', () => {
  for (const ok of ['a.py', 'hot_fire.py', 'a-b.2.py']) assert.equal(validScriptName(ok), true, ok);
  for (const bad of ['../a.py', 'a/b.py', 'a.pyi', '.hidden.py', 'a.txt', '', 'a..py', 5, null]) assert.equal(validScriptName(bad), false, String(bad));
});

test('reads *.py in name order and ignores everything else, including the stub and backups', () => {
  const dir = tmp();
  try {
    fs.writeFileSync(path.join(dir, 'b.py'), 'B');
    fs.writeFileSync(path.join(dir, 'a.py'), 'A');
    fs.writeFileSync(path.join(dir, STUB_NAME), 'stub');
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'x');
    fs.mkdirSync(path.join(dir, 'backups'));
    fs.writeFileSync(path.join(dir, 'backups', 'a.2026.py'), 'old');
    const store = new ProgramStore(dir, { watch: false });
    assert.deepEqual(Object.keys(store.files()), ['a.py', 'b.py']);
    assert.deepEqual(store.list().map((f) => f.name), ['a.py', 'b.py']);
    assert.equal(store.read('a.py'), 'A');
    assert.equal(store.read('nope.py'), null);
  } finally { rm(dir); }
});

test('a missing folder is no scripts, not an error; a save creates it', () => {
  const dir = path.join(tmp(), 'later');
  try {
    const store = new ProgramStore(dir, { watch: false });
    assert.deepEqual(store.files(), {});
    assert.equal(store.save('a.py', 'x = 1\n').ok, true);
    assert.equal(fs.readFileSync(path.join(dir, 'a.py'), 'utf8'), 'x = 1\n');
  } finally { rm(path.dirname(dir)); }
});

test('save backs up the old text first, announces one change, and refuses bad names', () => {
  const dir = tmp();
  try {
    fs.writeFileSync(path.join(dir, 'a.py'), 'OLD');
    const store = new ProgramStore(dir, { watch: false });
    const changes = [];
    store.on('change', (names, how) => changes.push([names, how]));
    const res = store.save('a.py', 'NEW');
    assert.equal(res.ok, true);
    assert.equal(fs.readFileSync(res.backup, 'utf8'), 'OLD');
    assert.match(path.basename(res.backup), /^a\.\d{4}-.*\.py$/);
    assert.equal(fs.readFileSync(path.join(dir, 'a.py'), 'utf8'), 'NEW');
    assert.deepEqual(changes, [[['a.py'], 'save']]);
    // the same text again is not a change
    assert.equal(store.save('a.py', 'NEW').changed, false);
    assert.equal(changes.length, 1);
    assert.equal(store.save('../evil.py', 'x').ok, false);
    assert.equal(store.save('a.txt', 'x').ok, false);
    assert.equal(store.save('a.py', 5).ok, false);
    assert.equal(fs.existsSync(path.join(dir, '..', 'evil.py')), false);
    assert.deepEqual(fs.readdirSync(dir).filter((f) => f.endsWith('.tmp')), [], 'no temporary file left');
  } finally { rm(dir); }
});

test('only the 20 newest backups of a file are kept', () => {
  const dir = tmp();
  try {
    const store = new ProgramStore(dir, { watch: false });
    store.save('a.py', '0');
    const backups = path.join(dir, 'backups');
    fs.mkdirSync(backups, { recursive: true });
    for (let i = 0; i < 25; i++) fs.writeFileSync(path.join(backups, `a.2026-01-01T00-00-${String(i).padStart(2, '0')}-000Z.py`), String(i));
    store.save('a.py', '1');
    assert.equal(fs.readdirSync(backups).filter((f) => f.startsWith('a.')).length, 20);
  } finally { rm(dir); }
});

test('an edit on disk is announced once after the debounce, however many events it took', async () => {
  const dir = tmp();
  const store = new ProgramStore(dir, { debounceMs: 80 });
  try {
    fs.writeFileSync(path.join(dir, 'a.py'), 'one');
    store.readAll();
    store.start();
    const changes = [];
    store.on('change', (names, how) => changes.push([names, how]));
    for (let i = 0; i < 6; i++) { fs.writeFileSync(path.join(dir, 'a.py'), `edit ${i}`); await sleep(10); }
    assert.equal(changes.length, 0, 'nothing before the quiet time');
    await sleep(400);
    assert.deepEqual(changes, [[['a.py'], 'disk']]);
    assert.equal(store.read('a.py'), 'edit 5');
    // our own save is one change, not a second one from the watcher
    changes.length = 0;
    store.save('a.py', 'saved here');
    await sleep(400);
    assert.deepEqual(changes, [[['a.py'], 'save']]);
    // a backup or the stub landing in the folder is not a script change
    changes.length = 0;
    store.writeStub('# stub');
    await sleep(300);
    assert.deepEqual(changes, []);
    // a new file
    fs.writeFileSync(path.join(dir, 'b.py'), 'new');
    await sleep(400);
    assert.deepEqual(changes, [[['b.py'], 'disk']]);
  } finally { store.close(); rm(dir); }
});

test('the editor stub lists the tags a script may name and the built-ins, and is only written next to scripts', () => {
  const config = {
    valves: [{ id: 'SV-LOXBB' }, { id: 'MV-F' }],
    sensors: [{ id: 'PT4' }, { id: 'GN2-BUS-PT' }, { id: 'log' }],
    bangbang: [{ id: 'bb-ox' }],
    gn2Press: { valve: 'MV-F' },
    autosequences: [{ id: 'seq-hotfire' }],
  };
  const text = buildStub({ config, summary: { sequences: [{ id: 'my_seq' }], params: [{ name: 'burn_time' }], vars: [{ name: 'count' }], consts: { K: 1 } } });
  for (const line of ['SV_LOXBB: Valve', 'MV_F: Valve', 'PT4: float', 'GN2_BUS_PT: float', 'bb_ox: Regulator', 'gn2Press: Regulator', 'seq_hotfire: Sequence',
    'my_seq: Sequence', 'burn_time: float', 'count: float', 'K: float', 'def hold_point(', 'def wait_until(', 'def trip(', 'armed: bool']) {
    assert.ok(text.includes(line), `stub lacks "${line}"`);
  }
  assert.equal(/^log: float/m.test(text), false, 'a sensor called log cannot be named by a script');

  const dir = tmp();
  try {
    const store = new ProgramStore(path.join(dir, 'none'), { watch: false });
    assert.equal(store.writeStub(text), false, 'no folder, no stub');
    fs.mkdirSync(path.join(dir, 'some'));
    const real = new ProgramStore(path.join(dir, 'some'), { watch: false });
    assert.equal(real.writeStub(text), true);
    assert.equal(fs.readFileSync(path.join(dir, 'some', STUB_NAME), 'utf8'), text);
    assert.deepEqual(Object.keys(real.files()), [], 'the stub is never a script and never in the bundle');
    real.readAll();
    assert.deepEqual(Object.keys(real.files()), []);
  } finally { rm(dir); }
});

test('the stub names come from the checker\'s name table when given one', () => {
  const text = buildStub({ config: { valves: [{ id: 'A-B' }], sensors: [], bangbang: [], autosequences: [] }, names: { A_B: 'A-B', goxPurge: 'goxPurge' } });
  assert.ok(text.includes('A_B: Valve'));
  assert.ok(text.includes('goxPurge: Regulator'));
});
