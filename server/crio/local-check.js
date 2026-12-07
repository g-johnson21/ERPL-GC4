/**
 * local-check.js — the StandScript checker, run on this laptop.
 *
 * Used when no controller is connected (docs/crio/SCRIPTING.md section 8): the
 * checker is the controller's own code, `python -m controller.script check`, so
 * there is one definition of the language wherever it runs. A connected
 * controller is asked instead (`bundle.check`), because it also reports what
 * activation would refuse for reasons that are not about scripts.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { findPython } from './local-controller.js';

/**
 * @param {object} o
 * @param {string} o.root   repo root (the checker runs in <root>/crio)
 * @param {Record<string,string>} o.files   {name.py: source}
 * @param {object} o.stand  the bundle's `stand` section
 * @returns {Promise<{valid:boolean, diagnostics:object[], summary:object|null, error:string|null}>}
 */
export function checkLocally({ root, files, stand, timeoutMs = 15000 }) {
  const py = findPython();
  if (!py) {
    return Promise.resolve({ valid: false, diagnostics: [], summary: null, error: 'Python 3.8+ was not found on PATH, so the scripts cannot be checked here (set GC_PYTHON, or connect a controller)' });
  }
  let dir;
  try {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-check-'));
    fs.writeFileSync(path.join(dir, 'stand.json'), JSON.stringify(stand));
    fs.mkdirSync(path.join(dir, 'scripts'));
    for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, 'scripts', name), text, 'utf8');
  } catch (err) {
    return Promise.resolve({ valid: false, diagnostics: [], summary: null, error: `Could not prepare the check: ${err.message}` });
  }
  const cleanup = () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* temp dir */ } };

  return new Promise((resolve) => {
    const child = spawn(py.cmd, [...py.args, '-u', '-m', 'controller.script', 'check', path.join(dir, 'scripts'), '--config', path.join(dir, 'stand.json'), '--json'],
      { cwd: path.join(root, 'crio'), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let out = '';
    let err = '';
    let done = false;
    const finish = (result) => { if (done) return; done = true; clearTimeout(timer); cleanup(); resolve(result); };
    const timer = setTimeout(() => { try { child.kill(); } catch { /* gone */ } finish({ valid: false, diagnostics: [], summary: null, error: 'the checker did not answer in time' }); }, timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (c) => { out += c; });
    child.stderr.on('data', (c) => { err += c; });
    child.on('error', (e) => finish({ valid: false, diagnostics: [], summary: null, error: `could not run the checker: ${e.message}` }));
    child.on('close', () => {
      try {
        const r = JSON.parse(out);
        finish({ valid: Boolean(r.ok), diagnostics: r.diagnostics || [], summary: r.summary || null, error: r.ok ? null : 'scripts did not check' });
      } catch {
        finish({ valid: false, diagnostics: [], summary: null, error: `the checker failed: ${(err || out).trim().split('\n').pop() || 'no output'}` });
      }
    });
  });
}
