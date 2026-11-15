/**
 * local-controller.js — start the Python controller on this computer.
 *
 * Used by `--driver=crio-sim`, and by the end-to-end test. The controller is
 * run exactly as it is on a cRIO (`python -m controller`, from crio/), with
 * one addition: `--exit-on-stdin-eof`. GC keeps the child's stdin open, so a
 * GC that is killed outright (no chance to run its shutdown) closes the pipe
 * and the child exits instead of lingering. A real cRIO never gets that flag:
 * it is meant to outlive the laptop.
 */
import { spawn, spawnSync } from 'node:child_process';
import path from 'node:path';

let cachedPython;

/**
 * A Python 3 interpreter on PATH, as { cmd, args } to put in front of the
 * script arguments, or null. `GC_PYTHON` wins. Each candidate has to run and
 * say it is Python 3: on Windows `python3` is often the Store stub that
 * prints a hint and exits non-zero.
 */
export function findPython() {
  if (cachedPython !== undefined) return cachedPython;
  const candidates = [];
  if (process.env.GC_PYTHON) candidates.push({ cmd: process.env.GC_PYTHON, args: [] });
  candidates.push({ cmd: 'python3', args: [] }, { cmd: 'python', args: [] }, { cmd: 'py', args: ['-3'] });
  cachedPython = null;
  for (const c of candidates) {
    try {
      const r = spawnSync(c.cmd, [...c.args, '-c', 'import sys; print(sys.version_info[0], sys.version_info[1])'],
        { encoding: 'utf8', timeout: 5000 });
      const m = r.status === 0 && /^3 (\d+)/.exec(r.stdout || '');
      if (m && Number(m[1]) >= 8) { cachedPython = c; break; }
    } catch { /* not installed */ }
  }
  return cachedPython;
}

/**
 * Start the controller and wait until it says it is listening.
 *
 * @param {object} o
 * @param {string} o.root            the repo root (the controller runs in <root>/crio)
 * @param {string} [o.node]
 * @param {number} [o.port]          0 picks a free one
 * @param {number} [o.scanHz]
 * @param {number} [o.telemetryHz]
 * @param {string} [o.plant]         'host:port' of the plant server
 * @param {string} [o.io]            'plant' | 'null'
 * @param {string} [o.standName]
 * @param {string} [o.token]
 * @param {string} [o.logDir]        where the controller writes its black-box files
 * @param {(line: string) => void} [o.onLine]   controller stderr, line by line
 * @returns {Promise<{ child, host, port, node, stop: () => Promise<void>, kill: () => void }>}
 */
export function startLocalController({
  root, node = 'gse', port = 0, scanHz = 100, telemetryHz = 50, plant, io = 'plant',
  standName = '', token, logDir, onLine = () => {}, timeoutMs = 15000,
}) {
  const py = findPython();
  if (!py) {
    return Promise.reject(new Error('Python 3.8+ was not found on PATH (set GC_PYTHON to its full path). --driver=crio-sim needs it.'));
  }
  const args = [
    ...py.args, '-u', '-m', 'controller',
    '--listen-host', '127.0.0.1', '--listen-port', String(port),
    '--node', node, '--scan-hz', String(scanHz), '--telemetry-hz', String(telemetryHz),
    '--io', io, '--exit-on-stdin-eof',
    ...(plant ? ['--plant', plant] : []),
    ...(standName ? ['--stand-name', standName] : []),
    ...(token ? ['--token', token] : []),
    // Never a --state-dir here: a simulator that boots into the configuration
    // of its last run would hide what GC sends it.
    ...(logDir ? ['--log-dir', logDir] : []),
  ];
  const child = spawn(py.cmd, args, { cwd: path.join(root, 'crio'), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });

  let exited = false;
  const exitPromise = new Promise((resolve) => child.once('exit', (code, signal) => { exited = true; resolve({ code, signal }); }));

  const tail = [];
  const lines = (stream, fn) => {
    let buf = '';
    stream.setEncoding('utf8');
    stream.on('data', (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) { fn(buf.slice(0, nl).replace(/\r$/, '')); buf = buf.slice(nl + 1); }
    });
  };
  lines(child.stderr, (l) => { tail.push(l); if (tail.length > 20) tail.shift(); onLine(l); });
  child.stdin.on('error', () => {});

  const kill = () => { if (!exited) { try { child.kill(); } catch { /* already gone */ } } };
  const stop = async () => {
    if (exited) return;
    try { child.stdin.end(); } catch { /* closed */ }          // asks it to leave
    const timer = setTimeout(kill, 1500);                       // then makes it
    await exitPromise;
    clearTimeout(timer);
  };

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { kill(); reject(new Error(`controller did not report ready within ${timeoutMs} ms`)); }, timeoutMs);
    lines(child.stdout, (l) => {
      let msg;
      try { msg = JSON.parse(l); } catch { return onLine(l); }
      if (msg.ready) {
        clearTimeout(timer);
        resolve({ child, host: msg.host, port: msg.port, node: msg.node, stop, kill });
      }
    });
    exitPromise.then(({ code }) => {
      clearTimeout(timer);
      reject(new Error(`controller exited (${code}) before it was ready:\n${tail.join('\n')}`));
    });
    child.once('error', (err) => { clearTimeout(timer); reject(err); });
  });
}
