/**
 * The script routes of server/index.js, against the real server process:
 *
 *   GET /api/scripts, POST /api/scripts/check, PUT /api/scripts/<name>,
 *   POST /api/params, POST /api/rules/enable, POST /api/sequence/proceed
 *
 * They exist on the control port of a cRIO driver and nowhere else: the
 * legacy drivers answer "not here", and the spectator listener has none of
 * them. The cRIO half needs Python (the real controller runs behind it) and
 * skips cleanly without it.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { findPython } from './local-controller.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const python = findPython();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
    s.on('error', reject);
  });
}

/** Start server/index.js with the arguments; resolves when it prints its banner. Cleanup is ordered and guarded. */
async function startServer(t, extra) {
  const port = await freePort();
  const spectator = await freePort();
  const child = spawn(process.execPath, ['server/index.js', `--port=${port}`, `--spectator-port=${spectator}`, '--pin=', ...extra],
    { cwd: root, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  let out = '';
  child.stdout.on('data', (c) => { out += c; });
  child.stderr.on('data', (c) => { out += c; });
  const exited = new Promise((r) => child.once('exit', r));
  t.after(async () => {
    try { child.kill(); } catch { /* gone */ }
    await Promise.race([exited, sleep(5000)]);
  });
  process.once('exit', () => { try { child.kill(); } catch { /* gone */ } });
  const end = Date.now() + 25000;
  while (!/Ctrl\+C to shut down/.test(out)) {
    if (Date.now() > end || child.exitCode !== null) throw new Error(`server did not start:\n${out}`);
    await sleep(50);
  }
  const call = async (base, method, p, body) => {
    const res = await fetch(`http://127.0.0.1:${base}${p}`, {
      method, headers: { 'Content-Type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    let json = null;
    try { json = await res.json(); } catch { /* not JSON */ }
    return { status: res.status, json };
  };
  return { port, spectator, control: (m, p, b) => call(port, m, p, b), watch: (m, p, b) => call(spectator, m, p, b) };
}

async function until(cond, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = await cond(); if (v) return v; await sleep(50); }
  return cond();
}

test('on a legacy driver the script routes say they are not there and the stand is unchanged', { timeout: 60000 }, async (t) => {
  const s = await startServer(t, ['--driver=simulator']);
  const got = await s.control('GET', '/api/scripts');
  assert.equal(got.status, 200);
  assert.equal(got.json.available, false);
  assert.equal(got.json.capable, false, 'the Config page hides the tab on this answer');
  for (const [m, p, b] of [['PUT', '/api/scripts/a.py', { source: 'x' }], ['POST', '/api/scripts/check', {}], ['POST', '/api/params', { name: 'a', value: 1 }],
    ['POST', '/api/rules/enable', { name: 'a', enabled: true }], ['POST', '/api/sequence/proceed', { token: 'h1' }]]) {
    const r = await s.control(m, p, b);
    assert.equal(r.status, 409, `${m} ${p}`);
    assert.equal(r.json.ok, false);
  }
  const state = (await s.control('GET', '/api/state')).json;
  assert.equal(state.program, undefined, 'a legacy snapshot has no script fields');
  assert.equal(state.scriptSequences, undefined);
});

test('the spectator port has none of the script routes', { timeout: 60000 }, async (t) => {
  const s = await startServer(t, ['--driver=simulator']);
  for (const [m, p, b] of [['GET', '/api/scripts'], ['PUT', '/api/scripts/a.py', { source: 'x' }], ['POST', '/api/scripts/check', {}], ['POST', '/api/params', {}],
    ['POST', '/api/rules/enable', {}], ['POST', '/api/sequence/proceed', {}], ['POST', '/api/sequence/start', {}]]) {
    const r = await s.watch(m, p, b);
    assert.ok(r.status === 403 || r.status === 404, `${m} ${p} -> ${r.status}`);
    assert.notEqual(r.json?.ok, true);
  }
});

test('cRIO: list, check, a breaking save is refused with diagnostics and the controller keeps its program, a fix syncs', { skip: python ? false : 'Python 3.8+ is not on PATH', timeout: 90000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-routes-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const good = 'from standscript import *\n\nburn = param(4.0, min=1, max=9, units="s")\n\n\n@sequence(label="Routes seq", requires_arm=False)\ndef routes_seq():\n    wait(burn)\n';
  fs.writeFileSync(path.join(dir, 'a.py'), good);
  const s = await startServer(t, ['--driver=crio-sim', `--scripts=${dir}`]);

  const listed = await until(async () => {
    const r = await s.control('GET', '/api/scripts');
    return r.json?.sync?.[0]?.state === 'in-sync' ? r : null;
  });
  assert.ok(listed, 'never in sync');
  assert.equal(listed.json.available, true);
  assert.deepEqual(listed.json.files.map((f) => f.name), ['a.py']);
  assert.equal(listed.json.files[0].source, good);
  assert.equal(listed.json.check.valid, true);
  assert.equal(listed.json.check.via, 'controller');
  assert.equal(listed.json.check.summary.params[0].name, 'burn');
  assert.ok((await s.control('GET', '/api/state')).json.scriptSequences.some((q) => q.id === 'routes_seq'));
  assert.ok(fs.existsSync(path.join(dir, 'standscript.pyi')), 'the editor stub is generated');

  // unsaved text can be checked without saving it
  const draft = await s.control('POST', '/api/scripts/check', { files: { 'a.py': `${good}\nopen(NOT_A_VALVE)\n` } });
  assert.equal(draft.json.valid, false);
  assert.equal(draft.json.diagnostics[0].file, 'a.py');
  assert.equal(fs.readFileSync(path.join(dir, 'a.py'), 'utf8'), good, 'a check saves nothing');

  // a save that breaks the check: saved to disk, refused by the controller, diagnostics returned, chip says differs
  const bad = `${good}\n\n@rule\ndef broken():\n    open(NOT_A_VALVE)\n`;
  const refused = await s.control('PUT', '/api/scripts/a.py', { source: bad });
  assert.equal(refused.status, 200);
  assert.equal(refused.json.ok, true);
  assert.ok(refused.json.backup, 'the old file was backed up');
  assert.equal(refused.json.check.valid, false);
  assert.match(refused.json.check.diagnostics[0].message, /NOT_A_VALVE/);
  assert.equal(refused.json.sync[0].state, 'differs');
  assert.equal(refused.json.sync[0].refused, true);
  const st = (await s.control('GET', '/api/state')).json;
  assert.equal(st.driver.devices[0].sync, 'differs');
  assert.ok(st.scriptSequences.some((q) => q.id === 'routes_seq'), 'the controller keeps its previous program');
  const status = (await s.control('GET', '/api/scripts')).json;
  assert.match(status.sync[0].refusal.diagnostics[0].message, /NOT_A_VALVE/);

  // the fix syncs
  const fixed = await s.control('PUT', '/api/scripts/a.py', { source: good });
  assert.equal(fixed.json.sync[0].state, 'in-sync');
  assert.equal((await s.control('GET', '/api/state')).json.driver.devices[0].sync, 'in-sync');

  // name rules
  assert.equal((await s.control('PUT', '/api/scripts/..%2Fevil.py', { source: 'x' })).status, 409);
  assert.equal((await s.control('PUT', '/api/scripts/notes.txt', { source: 'x' })).status, 409);
  assert.equal((await s.control('PUT', '/api/scripts/a.py', {})).status, 409);

  // parameters are checked against their limits by the controller
  const ok = await s.control('POST', '/api/params', { name: 'burn', value: 6 });
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  assert.equal((await s.control('GET', '/api/state')).json.program.params.burn, 6);
  const over = await s.control('POST', '/api/params', { name: 'burn', value: 99 });
  assert.equal(over.status, 409);
  assert.equal((await s.control('POST', '/api/params', { name: 'nope', value: 1 })).status, 409);
  assert.equal((await s.control('POST', '/api/rules/enable', { name: 'nope', enabled: true })).status, 409);
  assert.equal((await s.control('POST', '/api/sequence/proceed', { token: 'h9' })).status, 409);

  // a save is refused while a sequence runs
  assert.equal((await s.control('POST', '/api/sequence/start', { id: 'routes_seq' })).status, 200);
  const during = await s.control('PUT', '/api/scripts/a.py', { source: `${good}# edit\n` });
  assert.equal(during.status, 409);
  assert.match(during.json.error, /sequence is running/);
  assert.equal(fs.readFileSync(path.join(dir, 'a.py'), 'utf8'), good);
  await s.control('POST', '/api/sequence/stop', {});
});
