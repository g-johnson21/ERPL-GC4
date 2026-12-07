/**
 * Tests for the OP rail's server side: the list saved into stand.json, the
 * current OP in memory, and what each change writes to the event log.
 *
 *   node --test server/ops.test.js
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { ConfigStore, validateConfig } from './config-store.js';
import { OpsTracker, DEFAULT_OPS, opsProblems } from './ops.js';

const REAL_CONFIG = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../config/stand.json');

/** A tracker over a throwaway copy of the real stand file, plus its log. */
function tracker(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gc4-ops-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'stand.json');
  const raw = JSON.parse(fs.readFileSync(REAL_CONFIG, 'utf8'));
  delete raw.ops;
  fs.writeFileSync(file, JSON.stringify(raw));
  const store = new ConfigStore(file);
  const logged = [];
  const ops = new OpsTracker({ configStore: store, log: (level, message, who) => logged.push({ level, message, who }) });
  return { ops, store, file, dir, logged };
}

test('a stand file without ops gets OP10..OP50 and nothing in progress', (t) => {
  const { ops } = tracker(t);
  assert.deepEqual(ops.snapshot(), { list: DEFAULT_OPS, current: -1 });
});

test('setting the current OP is logged and range-checked', (t) => {
  const { ops, logged } = tracker(t);
  assert.equal(ops.setCurrent(1, 'op-a').ok, true);
  assert.equal(ops.snapshot().current, 1);
  assert.deepEqual(logged.at(-1), { level: 'info', message: 'OP20 in progress', who: 'op-a' });
  assert.equal(ops.setCurrent(5).ok, false);
  assert.equal(ops.setCurrent('2').ok, false);
  assert.equal(ops.setCurrent(-1).ok, true);
  assert.match(logged.at(-1).message, /reset/);
});

test('an edited list is written to stand.json, without a backup, and the rest of the file is untouched', (t) => {
  const { ops, store, file, dir } = tracker(t);
  const before = JSON.parse(fs.readFileSync(file, 'utf8'));
  let reloaded = null;
  store.on('reload', (_cfg, changed) => { reloaded = changed; });

  assert.equal(ops.setList([' OP10', 'Leak check', 'OP30'], 1).ok, true);
  const after = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(after.ops, ['OP10', 'Leak check', 'OP30']);
  delete after.ops;
  assert.deepEqual(after, before, 'no normalized defaults baked into the file');
  assert.deepEqual(reloaded, ['ops'], 'stations take it in place');
  assert.equal(fs.existsSync(path.join(dir, 'backups')), false);
  assert.deepEqual(ops.snapshot(), { list: ['OP10', 'Leak check', 'OP30'], current: 1 });
});

test('shortening the list never leaves the current OP past its end', (t) => {
  const { ops } = tracker(t);
  ops.setCurrent(4);
  assert.equal(ops.setList(['OP10', 'OP20']).ok, true);
  assert.equal(ops.snapshot().current, 1);
});

test('a bad list is refused and the file is not written', (t) => {
  const { ops, file } = tracker(t);
  const before = fs.readFileSync(file, 'utf8');
  assert.equal(ops.setList(['OP10', '']).ok, false);
  assert.equal(ops.setList('OP10').ok, false);
  assert.equal(ops.setList(['OP10'], 3).ok, false);
  assert.equal(ops.setList(undefined).ok, false);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
});

test('the config validator checks ops too', () => {
  assert.deepEqual(opsProblems(undefined), []);
  assert.equal(opsProblems(['x'.repeat(40)]).length, 1);
  assert.ok(validateConfig({ valves: [], sensors: [], ops: [3] }).some((e) => e.startsWith('ops[0]')));
});
