/**
 * program-store.js — the StandScript files on this computer (docs/crio/SCRIPTING.md
 * section 8), the way config-store.js is the stand config.
 *
 * Scripts live in `scripts/<stand>/*.py`, tracked in git and edited in any
 * editor or on the Scripts tab. This class reads them, saves one at a time
 * (backing the old text up first, as the config store does), and watches the
 * folder so an edit made elsewhere is checked and synced on the same rules as a
 * config change. It knows nothing about the controller: remote-stand.js decides
 * what a change means.
 *
 * It also writes `standscript.pyi`, the editor stub that lets an IDE underline a
 * misspelled valve before the checker does. The stub is generated, git-ignored,
 * and never part of the bundle (only `*.py` is read).
 */
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';

export const STUB_NAME = 'standscript.pyi';
const BACKUP_KEEP = 20;
const MAX_FILE_BYTES = 256 * 1024;

// One rule for the browser and the server: which file names are scripts.
import { validScriptName } from '../../public/js/scripts-model.js';
export { validScriptName };

/** The folder for a stand: `scripts/<stand name lowercased>`, unless something overrides it. */
export function scriptsDirFor({ root, standName, override }) {
  if (override) return path.resolve(root, String(override));
  const slug = String(standName || 'stand').toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'stand';
  return path.join(root, 'scripts', slug);
}

export class ProgramStore extends EventEmitter {
  /**
   * @param {string} dir
   * @param {object} [o]
   * @param {number} [o.debounceMs]   quiet time after a file-system event before the folder is re-read
   * @param {boolean} [o.watch]       false in tests that drive rescan() by hand
   */
  constructor(dir, { debounceMs = 250, watch = true } = {}) {
    super();
    this.dir = path.resolve(dir);
    this.debounceMs = debounceMs;
    this.watchWanted = watch;
    this.sources = new Map();   // name -> text, sorted by name on the way out
    this.meta = new Map();      // name -> { bytes, mtime }
    this.watcher = null;
    this.timer = null;
    this.readAll();
  }

  /** `{ 'a.py': text }` in name order: what goes in the bundle. */
  files() {
    const out = {};
    for (const name of [...this.sources.keys()].sort()) out[name] = this.sources.get(name);
    return out;
  }

  list() {
    return [...this.sources.keys()].sort().map((name) => ({ name, ...this.meta.get(name) }));
  }

  read(name) { return this.sources.get(name) ?? null; }

  /** Read the folder fresh. Returns whether anything differs from what was held. */
  readAll() {
    const next = new Map();
    const meta = new Map();
    let names = [];
    try { names = fs.readdirSync(this.dir); } catch { /* no folder: no scripts */ }
    for (const name of names.filter(validScriptName)) {
      const file = path.join(this.dir, name);
      try {
        const st = fs.statSync(file);
        if (!st.isFile() || st.size > MAX_FILE_BYTES) continue;
        next.set(name, fs.readFileSync(file, 'utf8'));
        meta.set(name, { bytes: st.size, mtime: st.mtimeMs });
      } catch { /* vanished between readdir and read; the next event settles it */ }
    }
    const same = next.size === this.sources.size && [...next].every(([k, v]) => this.sources.get(k) === v);
    this.sources = next;
    this.meta = meta;
    return !same;
  }

  /** What changed on disk is re-read and announced once, however many events it took. */
  rescan() {
    const before = new Map(this.sources);
    if (!this.readAll()) return false;
    const names = [...new Set([...before.keys(), ...this.sources.keys()])]
      .filter((n) => before.get(n) !== this.sources.get(n)).sort();
    this.emit('change', names, 'disk');
    return true;
  }

  /**
   * Start watching the folder. A folder that does not exist yet is not an
   * error (a stand with no scripts); saving a file creates it, and the watch
   * is then started by the save.
   */
  start() {
    if (!this.watchWanted || this.watcher) return;
    try {
      this.watcher = fs.watch(this.dir, { persistent: false }, (_ev, file) => {
        // Names only matter for the filter: a change in backups/ or to the stub
        // is not a script. A rescan that finds nothing different stays silent.
        if (file && !validScriptName(String(file))) return;
        clearTimeout(this.timer);
        this.timer = setTimeout(() => { try { this.rescan(); } catch (err) { this.emit('error', err); } }, this.debounceMs);
        this.timer.unref?.();
      });
      this.watcher.on('error', () => { this.stopWatching(); });
    } catch { this.watcher = null; }
  }

  stopWatching() {
    clearTimeout(this.timer);
    this.timer = null;
    try { this.watcher?.close(); } catch { /* already closed */ }
    this.watcher = null;
  }

  close() { this.stopWatching(); }

  /**
   * Write one file. The old text is copied to `backups/` first, so a bad edit
   * at the pad is always recoverable. Returns {ok, error?, backup?}.
   * Refusing while a sequence runs is the caller's business (it knows).
   */
  save(name, source) {
    if (!validScriptName(name)) return { ok: false, error: `"${name}" is not a script file name (letters, digits, _ - . and ending in .py)` };
    if (typeof source !== 'string') return { ok: false, error: 'source must be text' };
    if (Buffer.byteLength(source, 'utf8') > MAX_FILE_BYTES) return { ok: false, error: `a script file is limited to ${MAX_FILE_BYTES / 1024} KiB` };
    const file = path.join(this.dir, name);
    let backup = null;
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      if (fs.existsSync(file)) {
        // A backup that fails is said and is not fatal, as in config-store.
        try {
          const backupDir = path.join(this.dir, 'backups');
          fs.mkdirSync(backupDir, { recursive: true });
          const stamp = new Date().toISOString().replace(/[:.]/g, '-');
          const base = name.slice(0, -3);
          backup = path.join(backupDir, `${base}.${stamp}.py`);
          fs.copyFileSync(file, backup);
          pruneBackups(backupDir, base, BACKUP_KEEP);
        } catch (err) {
          backup = null;
          console.warn('[scripts] backup failed:', err.message);
        }
      }
      // Through a temporary file and a rename: a crash mid-write must not leave half a script.
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, source, 'utf8');
      fs.renameSync(tmp, file);
    } catch (err) {
      return { ok: false, error: `Could not write ${name}: ${err.message}` };
    }
    const before = this.sources.get(name);
    this.readAll();
    // The watcher will see this write too, find nothing different from what is
    // held now, and say nothing: one save is one change.
    if (before !== source) this.emit('change', [name], 'save');
    if (this.watchWanted && !this.watcher) this.start();
    return { ok: true, backup, changed: before !== source };
  }

  /** Write the editor stub next to the scripts. Failure to write it is not an error worth stopping for. */
  writeStub(text) {
    const file = path.join(this.dir, STUB_NAME);
    try {
      if (!fs.existsSync(this.dir)) return false;           // no scripts, no stub
      if (fs.existsSync(file) && fs.readFileSync(file, 'utf8') === text) return true;
      fs.writeFileSync(file, text, 'utf8');
      return true;
    } catch { return false; }
  }
}

function pruneBackups(dir, base, keep) {
  const re = new RegExp(`^${base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.\\d{4}-.*\\.py$`);
  const files = fs.readdirSync(dir).filter((f) => re.test(f)).sort();
  for (const f of files.slice(0, Math.max(0, files.length - keep))) fs.unlinkSync(path.join(dir, f));
}

// ---------------------------------------------------------------- stub ----

const BUILTIN_VALUES = { armed: 'bool', aborted: 'bool', link_ok: 'bool', scan_time: 'float' };
const RESERVED = new Set([...Object.keys(BUILTIN_VALUES),
  'open', 'close', 'pulse', 'log', 'warn', 'abort', 'safe_all', 'start', 'run', 'wait', 'at', 'wait_until', 'hold_point', 'valid',
  'rate', 'avg', 'elapsed', 'abs', 'min', 'max', 'clamp', 'round', 'ton', 'tof', 'rising', 'falling', 'param', 'trip', 'permit',
  'guard', 'sequence', 'rule', 'when', 'standscript']);

/**
 * The `standscript.pyi` text: every tag a script may name (taken from the
 * checker's own name table, so a tag the checker skips is not offered), the
 * stand values, and the built-ins. `names` is `{script name: tag id}` from a
 * `bundle.check` summary; `config` classifies each tag.
 */
export function buildStub({ names = {}, config = {}, summary = null } = {}) {
  const valves = new Set((config.valves || []).map((v) => v.id));
  const sensors = new Set((config.sensors || []).map((s) => (typeof s === 'string' ? s : s.id)));
  const regs = new Set([...(config.bangbang || []).map((b) => b.id), config.gn2Press ? (config.gn2Press.id || 'gn2Press') : null,
    config.goxPurge ? (config.goxPurge.id || 'goxPurge') : null].filter(Boolean));
  const seqs = new Set((config.autosequences || []).map((s) => s.id));
  // The GOX purge loop is synthesized in the bundle, not named in the GC config.
  if (Object.values(names).includes('goxPurge')) regs.add('goxPurge');

  // The checker's own rule: a hyphen becomes an underscore, and a tag that is
  // not then an identifier, or is a built-in, cannot be named by a script.
  const toName = (id) => {
    const n = String(id).replace(/-/g, '_');
    return /^[A-Za-z_][A-Za-z0-9_]*$/.test(n) && !RESERVED.has(n) ? n : null;
  };
  const all = Object.keys(names).length ? Object.entries(names) : [
    ...valves, ...sensors, ...regs, ...seqs,
  ].map((id) => [toName(id), id]).filter(([n]) => n);
  const tags = [];
  for (const [name, id] of [...all].sort(([a], [b]) => a.localeCompare(b))) {
    const kind = valves.has(id) ? 'Valve' : regs.has(id) ? 'Regulator' : seqs.has(id) ? 'Sequence' : sensors.has(id) ? 'float' : null;
    if (kind) tags.push(`${name}: ${kind}${id !== name ? `   # ${id}` : ''}`);
  }
  const fromScripts = [];
  for (const s of summary?.sequences || []) fromScripts.push(`${s.id}: Sequence`);
  for (const p of summary?.params || []) fromScripts.push(`${p.name}: float`);
  for (const v of summary?.vars || []) fromScripts.push(`${v.name}: float`);
  for (const k of Object.keys(summary?.consts || {})) fromScripts.push(`${k}: float`);

  return [
    '# standscript.pyi - generated by GC-4 from the stand config and the scripts. Do not edit:',
    '# it is rewritten whenever the config or a script changes, and it is git-ignored.',
    '# It only teaches an editor the names; the controller never reads it.',
    'from typing import Optional, Callable, Any',
    '',
    'class Valve:',
    '    is_open: bool',
    '    is_closed: bool',
    '    owner: bool',
    '    time_in_state: float',
    '    amps: Optional[float]',
    '    energized: Optional[bool]',
    '    fault: bool',
    '',
    'class Regulator:',
    '    enabled: bool',
    '    active: bool',
    '    setpoint: float',
    '    deadband: float',
    '    def enable(self, **settings: float) -> bool: ...',
    '    def disable(self) -> bool: ...',
    '    def set(self, **settings: float) -> bool: ...',
    '',
    'class Sequence:',
    '    running: bool',
    '',
    ...Object.entries(BUILTIN_VALUES).map(([k, t]) => `${k}: ${t}`),
    '',
    'def open(valve: Valve) -> bool: ...',
    'def close(valve: Valve) -> bool: ...',
    'def pulse(valve: Valve, seconds: float) -> bool: ...',
    'def log(message: str) -> None: ...',
    'def warn(message: str) -> None: ...',
    'def abort(message: str) -> None: ...',
    'def safe_all() -> None: ...',
    'def start(sequence: Sequence) -> bool: ...',
    'def run(sequence: Sequence) -> None: ...',
    'def wait(seconds: float) -> None: ...',
    'def at(t: float) -> None: ...',
    'def wait_until(cond: bool, timeout: Optional[float] = None, hold: float = 0) -> bool: ...',
    'def hold_point(message: str) -> None: ...',
    'def valid(sensor: float) -> bool: ...',
    'def rate(sensor: float, window: float = 0.5) -> Optional[float]: ...',
    'def avg(sensor: float, window: float) -> Optional[float]: ...',
    'def elapsed() -> float: ...',
    'def clamp(x: float, lo: float, hi: float) -> float: ...',
    'def ton(cond: bool, seconds: float) -> bool: ...',
    'def tof(cond: bool, seconds: float) -> bool: ...',
    'def rising(cond: bool) -> bool: ...',
    'def falling(cond: bool) -> bool: ...',
    'def param(default: float, min: Optional[float] = None, max: Optional[float] = None, units: str = "") -> float: ...',
    'def trip(cond: bool, hold: float = 0, message: str = "", when: bool = True, name: Optional[str] = None) -> None: ...',
    'def permit(valve: Valve, to: str, when: bool, message: str = "") -> None: ...',
    'def guard(cond: bool, message: str = "", on_fail: Any = "abort") -> Any: ...',
    'def sequence(fn: Optional[Callable] = None, **options: Any) -> Any: ...',
    'def rule(fn: Optional[Callable] = None, **options: Any) -> Any: ...',
    'def when(cond: bool, hold: float = 0, **options: Any) -> Any: ...',
    '',
    '# The stand\'s tags (a hyphen is an underscore in a script)',
    ...tags,
    ...(fromScripts.length ? ['', '# Declared in the scripts', ...[...new Set(fromScripts)]] : []),
    '',
  ].join('\n');
}
