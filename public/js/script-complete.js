/* script-complete.js — what the script editor offers as you type, as pure functions.
 *
 * Nothing here touches the DOM. completionsAt(text, caret, ctx) says what to
 * offer for a text and a caret; buildCatalog() turns the stand config and the
 * controller's program summary into the names it offers from.
 *
 * It offers exactly what the language accepts, from the same sources the checker
 * uses (crio/controller/script/check.py and model.py; SCRIPTING.md sections 3-5
 * and 12), so a completion never walks the user into an error:
 *   - the built-in functions, with the unit they may be used in (`wait` only in a
 *     @sequence, `start` only in a @rule or @when, `guard` after `with`, `param`
 *     at the top level, `trip` and `permit` at the start of a top-level line);
 *   - the stand values and the keywords the language has;
 *   - every valve, sensor, regulator and JSON sequence the config gives a script
 *     (with its real id), and the script's own constants, parameters, variables,
 *     sequences and the locals of the unit being typed in;
 *   - attributes after a dot, by the kind of object, and keyword arguments inside
 *     a call (`setpoint=` in `bb_ox.enable(`, `label=` in `@sequence(`).
 * A rule or @when function is not offered as a value: the checker refuses it
 * ("is a rule and cannot be used as a value").
 *
 * Nothing is offered inside a comment, inside a string, or after the format
 * colon of an f-string; a name inside the braces of an f-string is.
 */

// ------------------------------------------------------------- the language --

/** Same set as BUILTIN_FUNCS / BUILTIN_VALUES in crio/controller/script/model.py. */
export const STAND_VALUES = [
  ['armed', 'True while the stand is armed'],
  ['aborted', 'True while an ABORT is latched'],
  ['link_ok', 'True while the GC heartbeat is inside linkLoss.afterMs'],
  ['scan_time', 'seconds since the previous scan began'],
];

/** `where`: any, sequence (a @sequence only), rule (a @rule or @when only). */
export const FUNCTIONS = [
  { name: 'open', cmd: true, sig: 'open(valve)', doc: 'command a valve open', where: 'any' },
  { name: 'close', cmd: true, sig: 'close(valve)', doc: 'command a valve closed', where: 'any' },
  { name: 'pulse', cmd: true, sig: 'pulse(valve, seconds)', doc: 'open now, command it closed after `seconds`; does not wait', where: 'any' },
  { name: 'log', cmd: true, sig: 'log(text)', doc: 'write a line to the event log', where: 'any' },
  { name: 'warn', cmd: true, sig: 'warn(text)', doc: 'write a warning to the event log', where: 'any' },
  { name: 'abort', cmd: true, sig: 'abort(text)', doc: 'latched stand-wide ABORT', where: 'any' },
  { name: 'safe_all', cmd: true, sig: 'safe_all()', doc: 'every actuator to its configured safe state', where: 'any' },
  { name: 'start', sig: 'start(sequence)', doc: 'start a sequence; returns whether it started', where: 'rule' },
  { name: 'run', sig: 'run(sequence)', doc: 'run another sequence to completion, inline', where: 'sequence' },
  { name: 'wait', sig: 'wait(seconds)', doc: 'continue after this long', where: 'sequence' },
  { name: 'at', sig: 'at(t)', doc: 'continue when sequence time reaches T+t', where: 'sequence' },
  { name: 'wait_until', sig: 'wait_until(cond, timeout=None, hold=0)', doc: 'continue when cond has held for `hold` s; False if `timeout` ran out', where: 'sequence' },
  { name: 'hold_point', sig: 'hold_point(message)', doc: 'stop until an operator presses Proceed', where: 'sequence' },
  { name: 'elapsed', sig: 'elapsed()', doc: 'seconds since this sequence started, less holds', where: 'sequence' },
  { name: 'valid', sig: 'valid(sensor)', doc: 'whether the sensor has a reading', where: 'any' },
  { name: 'rate', sig: 'rate(sensor, window=0.5)', doc: 'slope per second over the window', where: 'any' },
  { name: 'avg', sig: 'avg(sensor, window)', doc: 'mean over the last `window` seconds', where: 'any' },
  { name: 'abs', sig: 'abs(x)', doc: 'absolute value', where: 'any' },
  { name: 'min', sig: 'min(a, b, ...)', doc: 'smallest of the values', where: 'any' },
  { name: 'max', sig: 'max(a, b, ...)', doc: 'largest of the values', where: 'any' },
  { name: 'clamp', sig: 'clamp(x, lo, hi)', doc: 'x held between lo and hi', where: 'any' },
  { name: 'round', sig: 'round(x, digits)', doc: 'round to a number of decimals', where: 'any' },
  { name: 'ton', sig: 'ton(cond, s)', doc: 'true once cond has held for s seconds without a break', where: 'any' },
  { name: 'tof', sig: 'tof(cond, s)', doc: 'stays true for s seconds after cond goes false', where: 'any' },
  { name: 'rising', sig: 'rising(cond)', doc: 'true for one scan on the rising edge', where: 'any' },
  { name: 'falling', sig: 'falling(cond)', doc: 'true for one scan on the falling edge', where: 'any' },
];

/** The statement keywords the checker lets through (everything else in Python is refused). */
export const KEYWORDS = ['def', 'if', 'elif', 'else', 'for', 'while', 'in', 'not', 'and', 'or', 'return', 'break', 'continue',
  'with', 'global', 'pass', 'True', 'False', 'None'];

export const DECORATORS = [
  { name: 'sequence', sig: '@sequence(label=..., requires_arm=..., ...)', doc: 'a procedure that takes time; started by an operator, a keybind, a rule or another sequence' },
  { name: 'rule', sig: '@rule  or  @rule(armed_only=..., enabled=...)', doc: 'logic that runs every scan, top to bottom; no waiting' },
  { name: 'when', sig: '@when(cond, hold=..., armed_only=..., enabled=...)', doc: 'runs its body once each time cond becomes true' },
];

/** Names of the attributes, from VALVE_ATTRS / REG_ATTRS / SEQ_ATTRS in check.py. */
const VALVE_MEMBERS = [
  ['is_open', 'the commanded state is open'],
  ['is_closed', 'the commanded state is closed'],
  ['owner', 'True while a regulator or a rule is holding the valve'],
  ['time_in_state', 'seconds since the valve last moved'],
  ['amps', 'coil current from the feedback card (None without one)'],
  ['energized', 'coil energized, from the feedback card (None without one)'],
  ['fault', 'feedback fault'],
];
const REG_ATTRS = {
  bangbang: [['enabled', 'the regulator is on'], ['active', 'the regulator is acting this scan'],
    ['setpoint', 'target pressure'], ['deadband', 'band around the setpoint']],
  gox: [['enabled', 'the purge loop is on'], ['active', 'the purge loop is acting this scan']],
};
/** Settings a regulator call takes: REG_KW in check.py. */
const REG_KW = {
  bangbang: ['setpoint', 'deadband', 'max_open_ms', 'min_interval_ms', 'max_open_seconds', 'overpressure', 'sensor'],
  gox: ['open_at', 'close_at', 'max_open_ms', 'dwell_ms'],
};
const REG_METHODS = {
  bangbang: [
    ['enable', 'enable(', 'enable(setpoint=..., deadband=...)', 'switch the regulator on, optionally changing its settings'],
    ['disable', 'disable()', 'disable()', 'switch the regulator off'],
    ['set', 'set(', 'set(setpoint=..., deadband=...)', 'change settings without switching it on or off'],
  ],
  gox: [
    ['enable', 'enable(', 'enable(open_at=..., close_at=...)', 'switch the purge loop on, optionally changing its settings'],
    ['disable', 'disable()', 'disable()', 'switch the purge loop off'],
    ['set', 'set(', 'set(open_at=..., close_at=...)', 'change settings without switching it on or off'],
  ],
};

/** Keyword arguments by callee, from the option tables in check.py. */
const CALL_KW = {
  sequence: ['label', 'style', 'requires_arm', 'confirm', 'keybind', 'hidden', 'on_fault', 'abbrev', 'description'],
  rule: ['armed_only', 'enabled'],
  when: ['hold', 'armed_only', 'enabled'],
  guard: ['message', 'on_fail'],
  trip: ['hold', 'message', 'when', 'name'],
  permit: ['to', 'when', 'message'],
  param: ['min', 'max', 'units'],
  wait_until: ['timeout', 'hold'],
};

// ----------------------------------------------------------------- catalog --

const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;
const BUILTIN_NAMES = new Set([...FUNCTIONS.map((f) => f.name), ...STAND_VALUES.map((v) => v[0]),
  'guard', 'param', 'trip', 'permit', 'sequence', 'rule', 'when', 'standscript']);

/** The name a script uses for a config id: hyphens become underscores. */
export const scriptName = (id) => String(id).replace(/-/g, '_');

const sensorId = (s) => (typeof s === 'string' ? s : s?.id);

/**
 * The names the config gives a script, as completion items, plus what kind of
 * object each is (for the attributes after a dot). `names` is the checker's own
 * table (script name -> id) from the program summary; before there is one, it is
 * derived from the config the way the checker does.
 *
 * @returns {{ tags: object[], kinds: Map<string,string>, script: object[] }}
 */
export function buildCatalog({ config = {}, summary = null, names = null } = {}) {
  const valves = new Map((config.valves || []).filter((v) => v && typeof v.id === 'string').map((v) => [v.id, v]));
  const sensors = new Map((config.sensors || []).map((s) => [sensorId(s), s]).filter(([id]) => typeof id === 'string'));
  const regs = new Map();
  for (const b of config.bangbang || []) if (typeof b?.id === 'string') regs.set(b.id, { kind: 'bangbang', cfg: b });
  if (config.gn2Press && typeof config.gn2Press === 'object') regs.set(config.gn2Press.id || 'gn2Press', { kind: 'bangbang', cfg: config.gn2Press });
  if (config.goxPurge && typeof config.goxPurge === 'object') regs.set(config.goxPurge.id || 'goxPurge', { kind: 'gox', cfg: config.goxPurge });
  const jseqs = new Map((config.autosequences || []).filter((s) => typeof s?.id === 'string').map((s) => [s.id, s]));

  let table = names;
  if (!table || !Object.keys(table).length) {
    table = {};
    for (const id of [...valves.keys(), ...sensors.keys(), ...regs.keys(), ...jseqs.keys()]) {
      const n = scriptName(id);
      if (IDENT.test(n) && !BUILTIN_NAMES.has(n)) table[n] = id;
    }
  }

  const tags = [];
  const kinds = new Map();
  for (const [name, id] of Object.entries(table)) {
    if (valves.has(id)) {
      const v = valves.get(id);
      tags.push({ label: name, insert: name, kind: 'valve', detail: `valve · ${id}`, info: v.name || '' });
      kinds.set(name, 'valve');
    } else if (sensors.has(id)) {
      const s = sensors.get(id);
      tags.push({ label: name, insert: name, kind: 'sensor', detail: `sensor · ${id}${s?.units ? ` · ${s.units}` : ''}`, info: s?.name || '' });
    } else if (regs.has(id)) {
      const r = regs.get(id);
      tags.push({ label: name, insert: name, kind: 'regulator', detail: `regulator · ${id} · ${r.kind === 'gox' ? 'GOX purge' : 'bang-bang'}`, info: r.cfg?.name || '' });
      kinds.set(name, r.kind === 'gox' ? 'regulator-gox' : 'regulator-bangbang');
    } else if (jseqs.has(id)) {
      const s = jseqs.get(id);
      tags.push({ label: name, insert: name, kind: 'sequence', detail: `sequence · ${id}`, info: s.name || '' });
      kinds.set(name, 'sequence');
    }
  }

  // What the controller's last check found in the scripts (all files).
  const script = [];
  for (const s of summary?.sequences || []) {
    script.push({ label: s.id, insert: s.id, kind: 'sequence', detail: `sequence · ${s.file}:${s.line}`, info: s.label && s.label !== s.id ? s.label : '' });
    kinds.set(s.id, 'sequence');
  }
  for (const p of summary?.params || []) script.push(paramItem(p.name, p));
  for (const v of summary?.vars || []) script.push({ label: v.name, insert: v.name, kind: 'var', detail: `variable · starts at ${fmt(v.initial)}`, info: '' });
  for (const [name, value] of Object.entries(summary?.consts || {})) script.push({ label: name, insert: name, kind: 'const', detail: `constant · ${fmt(value)}`, info: '' });
  return { tags, kinds, script };
}

const fmt = (v) => (typeof v === 'boolean' ? (v ? 'True' : 'False') : v === null || v === undefined ? 'None' : String(v));

function paramItem(name, p) {
  const range = p.min != null || p.max != null ? ` · ${p.min ?? '…'} – ${p.max ?? '…'}${p.units ? ` ${p.units}` : ''}` : (p.units ? ` · ${p.units}` : '');
  return { label: name, insert: name, kind: 'param', detail: `param · default ${fmt(p.default)}${range}`, info: '' };
}

// ------------------------------------------------- the script's own names --

/**
 * A light parse of the text in the editor: the top-level constants, variables,
 * parameters and units it defines, so a name just typed is offered before the
 * file is saved or checked. It is not a parser; the checker is the authority.
 */
export function parseDefinitions(text) {
  const out = { items: [], kinds: new Map() };
  const lines = text.split('\n');
  let pending = null;                 // 'sequence' | 'rule' | 'when' from the decorator above
  lines.forEach((line, i) => {
    let m;
    if ((m = /^@(sequence|rule|when)\b/.exec(line))) { pending = m[1]; return; }
    if ((m = /^def\s+([A-Za-z_]\w*)\s*\(/.exec(line))) {
      if (pending === 'sequence') {
        const label = /label\s*=\s*"([^"]*)"/.exec(lines.slice(Math.max(0, i - 4), i).join(' '))?.[1] ?? '';
        out.items.push({ label: m[1], insert: m[1], kind: 'sequence', detail: `sequence · this file:${i + 1}`, info: label });
        out.kinds.set(m[1], 'sequence');
      }
      pending = null;
      return;
    }
    // Anything else at column 0 between a decorator and its def means the decorator was not one of ours.
    if (line && !/^[\s#@)]/.test(line)) pending = null;
    if ((m = /^([A-Za-z_]\w*)\s*=(?!=)\s*(.*)$/.exec(line))) {
      const [, name, rhs] = m;
      const value = stripTrailingComment(rhs).trim();
      if (/^param\s*\(/.test(value)) {
        const args = value.replace(/^param\s*\(/, '');
        const num = (k) => { const x = new RegExp(`${k}\\s*=\\s*(-?[\\d.]+)`).exec(args); return x ? Number(x[1]) : null; };
        out.items.push(paramItem(name, {
          default: /^\s*(-?[\d.]+)/.exec(args)?.[1] ?? '?', min: num('min'), max: num('max'), units: /units\s*=\s*"([^"]*)"/.exec(args)?.[1] ?? '',
        }));
      } else if (/^[A-Z][A-Z0-9_]*$/.test(name)) {
        out.items.push({ label: name, insert: name, kind: 'const', detail: `constant · ${value}`, info: '' });
      } else {
        out.items.push({ label: name, insert: name, kind: 'var', detail: `variable · starts at ${value}`, info: '' });
      }
    }
  });
  return out;
}

function stripTrailingComment(s) {
  let q = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) { if (c === '\\') i++; else if (c === q) q = ''; } else if (c === '"' || c === "'") q = c; else if (c === '#') return s.slice(0, i);
  }
  return s;
}

const indentOf = (line) => /^[ \t]*/.exec(line)[0].length;
const isBlank = (line) => line.trim() === '' || line.trim().startsWith('#');

/**
 * The unit the caret is in: where it is as the line number of its `def` (0-based
 * index) and what its decorator says. `kind` is 'sequence', 'rule' (a @rule or
 * a @when: both run every scan), 'unknown' (a def with no recognised decorator)
 * or null at the top level. `end` is the index of the unit's last line.
 */
export function unitAt(text, caret) {
  const lines = text.split('\n');
  const row = text.slice(0, caret).split('\n').length - 1;
  const before = text.slice(text.lastIndexOf('\n', caret - 1) + 1, caret);
  // A line being typed from column 0 is a top-level statement, whatever is above it.
  if (before === '' || !/^\s/.test(before)) return { kind: null };
  for (let i = row - 1; i >= 0; i--) {
    const ln = lines[i];
    if (isBlank(ln) || indentOf(ln) > 0) continue;
    if (!/^def\s/.test(ln)) return { kind: null };
    // The decorator is the `@...` just above the def (a call may run over several lines).
    let kind = 'unknown';
    let depth = 0;
    for (let d = i - 1; d >= 0; d--) {
      depth += (lines[d].match(/\)/g) || []).length - (lines[d].match(/\(/g) || []).length;
      if (/^@/.test(lines[d]) && depth <= 0) {
        const m = /^@(sequence|rule|when)\b/.exec(lines[d]);
        if (m) kind = m[1] === 'sequence' ? 'sequence' : 'rule';
        break;
      }
      if (depth <= 0) break;
    }
    let end = lines.length - 1;
    for (let k = i + 1; k < lines.length; k++) if (!isBlank(lines[k]) && indentOf(lines[k]) === 0) { end = k - 1; break; }
    return { kind, def: i, end };
  }
  return { kind: null };
}

/** The locals of the unit the caret is in: names assigned or looped over in it, except the ones it declares `global`. */
export function localsAt(text, caret) {
  const unit = unitAt(text, caret);
  if (unit.def === undefined) return [];
  const lines = text.split('\n').slice(unit.def + 1, unit.end + 1);
  const globals = new Set();
  const names = [];
  for (const ln of lines) {
    let m;
    if ((m = /^\s+global\s+(.+)$/.exec(ln))) m[1].split(',').forEach((g) => globals.add(g.trim()));
    else if ((m = /^\s+([A-Za-z_]\w*)\s*=(?!=)/.exec(ln))) names.push(m[1]);
    else if ((m = /^\s+for\s+([A-Za-z_]\w*)\s+in\b/.exec(ln))) names.push(m[1]);
  }
  return [...new Set(names)].filter((n) => !globals.has(n));
}

// ------------------------------------------------------------------ scanner --

/**
 * Walk the text up to the caret, tracking comments, strings (with f-string
 * braces) and open calls, so completion knows whether a name may be typed here
 * and which call's arguments the caret is in.
 */
export function scanContext(text, caret) {
  const calls = [];
  let mode = 'code';                  // code | comment | str | fexpr
  let quote = '';
  let triple = false;
  let isF = false;
  let spec = false;
  for (let i = 0; i < caret; i++) {
    const ch = text[i];
    if (mode === 'comment') { if (ch === '\n') mode = 'code'; continue; }
    if (mode === 'fexpr') {
      if (ch === '}') mode = 'str';
      else if (ch === ':') spec = true;
      continue;
    }
    if (mode === 'str') {
      if (ch === '\\') { i++; continue; }
      if (triple ? text.startsWith(quote.repeat(3), i) : ch === quote) { mode = 'code'; if (triple) i += 2; continue; }
      if (!triple && ch === '\n') { mode = 'code'; continue; }
      if (isF && ch === '{') {
        if (text[i + 1] === '{') { i++; continue; }
        mode = 'fexpr'; spec = false;
      }
      continue;
    }
    if (ch === '#') { mode = 'comment'; continue; }
    if (ch === '"' || ch === "'") {
      triple = text.startsWith(ch.repeat(3), i);
      quote = ch;
      isF = /(?:^|[^A-Za-z0-9_])[rRbB]?[fF][rRbB]?$/.test(text.slice(Math.max(0, i - 3), i));
      mode = 'str';
      spec = false;
      if (triple) i += 2;
      continue;
    }
    if (ch === '(') {
      const m = /([A-Za-z_]\w*)(?:\.([A-Za-z_]\w*))?\s*$/.exec(text.slice(Math.max(0, i - 80), i));
      calls.push(m ? (m[2] ? { obj: m[1], name: m[2] } : { obj: null, name: m[1] }) : { obj: null, name: null });
    } else if (ch === ')') calls.pop();
  }
  return { mode, spec, call: calls[calls.length - 1] ?? null };
}

// -------------------------------------------------------------- completion --

const KIND_ORDER = { local: 0, param: 1, var: 1, const: 1, valve: 2, sensor: 2, regulator: 2, sequence: 2, kwarg: 0, attr: 0, method: 0, function: 3, value: 3, decorator: 0, keyword: 4 };

function rank(prefix, label) {
  if (!prefix) return 1;
  if (label === prefix) return 0;
  if (label.startsWith(prefix)) return 1;
  const l = label.toLowerCase();
  const p = prefix.toLowerCase();
  if (l.startsWith(p)) return 2;
  if (p.length >= 2 && l.includes(p)) return 3;
  return -1;
}

function filterItems(prefix, items) {
  const scored = [];
  const seen = new Set();
  for (const it of items) {
    const key = `${it.kind}|${it.label}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const r = rank(prefix, it.label);
    if (r >= 0) scored.push([r, KIND_ORDER[it.kind] ?? 5, it]);
  }
  scored.sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2].label.localeCompare(b[2].label));
  return scored.map((s) => s[2]);
}

function memberItems(kind) {
  if (kind === 'valve') return VALVE_MEMBERS.map(([n, doc]) => ({ label: n, insert: n, kind: 'attr', detail: `valve attribute · ${doc}`, info: '' }));
  if (kind === 'sequence') return [{ label: 'running', insert: 'running', kind: 'attr', detail: 'sequence attribute · True while it runs', info: '' }];
  if (kind === 'regulator-bangbang' || kind === 'regulator-gox') {
    const k = kind === 'regulator-gox' ? 'gox' : 'bangbang';
    return [
      ...REG_ATTRS[k].map(([n, doc]) => ({ label: n, insert: n, kind: 'attr', detail: `regulator attribute · ${doc}`, info: '' })),
      ...REG_METHODS[k].map(([n, ins, sig, doc]) => ({ label: n, insert: ins, kind: 'method', detail: `${sig} · ${doc}`, info: '' })),
    ];
  }
  return [];
}

function functionItem(f) {
  return { label: f.name, insert: /\(\)$/.test(f.sig) ? `${f.name}()` : `${f.name}(`, kind: 'function', detail: `${f.sig} · ${f.doc}`, info: '' };
}

/**
 * The built-ins that make sense where the caret is. `mode` is 'top' (a top-level
 * line), 'expr' (inside the parentheses of a top-level trip, permit, param or
 * decorator: a condition, so no commands), or the kind of unit.
 */
function builtinItems(lineBefore, mode) {
  const items = [];
  for (const f of FUNCTIONS) {
    if (mode === 'top') break;                                // a top-level line holds only trip, permit, param and definitions
    if (mode === 'expr' && (f.cmd || f.where !== 'any')) continue;
    if (f.where === 'sequence' && mode !== 'sequence' && mode !== 'unknown' && mode !== 'expr') continue;
    if (f.where === 'rule' && mode !== 'rule' && mode !== 'unknown') continue;
    items.push(functionItem(f));
  }
  if (mode !== 'top') for (const [name, doc] of STAND_VALUES) items.push({ label: name, insert: name, kind: 'value', detail: `stand value · ${doc}`, info: '' });
  const kws = mode === 'top' ? ['def', 'True', 'False', 'None'] : mode === 'expr' ? ['not', 'and', 'or', 'True', 'False', 'None'] : KEYWORDS;
  for (const k of kws) items.push({ label: k, insert: k, kind: 'keyword', detail: 'keyword', info: '' });
  if (/^\s*with\s+$/.test(lineBefore)) items.push({ label: 'guard', insert: 'guard(', kind: 'function', detail: 'guard(cond, message=..., on_fail=...) · leave the block and act if cond goes false', info: '' });
  if (/^\s*for\b.*\bin\s+$/.test(lineBefore)) items.push({ label: 'range', insert: 'range(', kind: 'function', detail: 'range(stop) · a for loop over a bounded count of constants', info: '' });
  if (mode === 'top' && /^[A-Za-z_]\w*\s*=\s*$/.test(lineBefore)) items.push({ label: 'param', insert: 'param(', kind: 'function', detail: 'param(default, min=, max=, units=) · a value tunable from GC without re-uploading', info: '' });
  if (mode === 'top' && lineBefore === '') {
    items.push({ label: 'trip', insert: 'trip(', kind: 'function', detail: 'trip(cond, hold=0, message=..., when=...) · always-on ABORT condition', info: '' });
    items.push({ label: 'permit', insert: 'permit(', kind: 'function', detail: 'permit(valve, to=, when=, message=) · refuse a command unless', info: '' });
  }
  return items;
}

/**
 * What to offer for `text` with the caret at `caret`, or null for nothing.
 *
 * @param {string} text
 * @param {number} caret
 * @param {{catalog?: ReturnType<typeof buildCatalog>}} ctx
 * @param {{explicit?: boolean}} [opts]  Ctrl+Space: offer even with nothing typed yet
 * @returns {null | {from:number, to:number, prefix:string, mode:'name'|'member'|'decorator', items:object[]}}
 */
export function completionsAt(text, caret, ctx = {}, { explicit = false } = {}) {
  const catalog = ctx.catalog ?? { tags: [], kinds: new Map(), script: [] };
  const scan = scanContext(text, caret);
  if (scan.mode === 'comment' || scan.mode === 'str' || (scan.mode === 'fexpr' && scan.spec)) return null;

  const lineBegin = text.lastIndexOf('\n', caret - 1) + 1;
  const m = /[A-Za-z0-9_]*$/.exec(text.slice(lineBegin, caret));
  const prefix = m[0];
  const from = caret - prefix.length;
  if (/^[0-9]/.test(prefix)) return null;
  const lineBefore = text.slice(lineBegin, from);
  const defs = parseDefinitions(text);
  const kinds = new Map([...catalog.kinds, ...defs.kinds]);

  // Attributes after a dot: only on a plain name we know the kind of.
  if (lineBefore.endsWith('.')) {
    const o = /([A-Za-z_]\w*)\.$/.exec(lineBefore);
    if (!o || /[A-Za-z0-9_.)\]]$/.test(lineBefore.slice(0, o.index))) return null;
    const items = filterItems(prefix, memberItems(kinds.get(o[1])));
    return finish({ from, to: caret, prefix, mode: 'member', items }, explicit);
  }
  // @sequence, @rule, @when
  if (lineBefore === '@') return finish({ from, to: caret, prefix, mode: 'decorator', items: filterItems(prefix, DECORATORS.map((d) => ({ label: d.name, insert: d.name, kind: 'decorator', detail: `${d.sig} · ${d.doc}`, info: '' }))) }, explicit);
  if (!prefix && !explicit) return null;

  // `from standscript import *` is the only import there is.
  if (/^\s*(from|import)\b/.test(lineBefore)) return null;
  // A name being created is the user's to choose.
  if (/^\s*def\s+$/.test(lineBefore) || /^\s*for\s+$/.test(lineBefore)) return null;

  const unit = unitAt(text, caret);
  const mode = unit.kind === null ? (scan.call ? 'expr' : 'top') : unit.kind;
  const items = [];
  const argStart = scan.mode === 'code' && scan.call && /[(,]$/.test(text.slice(0, from).trimEnd());
  if (argStart) {
    const c = scan.call;
    let kw = null;
    if (c.obj && kinds.has(c.obj) && /^(enable|set)$/.test(c.name)) kw = REG_KW[kinds.get(c.obj) === 'regulator-gox' ? 'gox' : 'bangbang'];
    else if (!c.obj && CALL_KW[c.name]) kw = CALL_KW[c.name];
    for (const k of kw || []) items.push({ label: k, insert: `${k}=`, kind: 'kwarg', detail: `argument of ${c.obj ? `${c.obj}.` : ''}${c.name}(…)`, info: '' });
  }

  const scriptItems = [...defs.items, ...catalog.script];
  if (/^\s*global\s+(?:[A-Za-z_]\w*\s*,\s*)*$/.test(lineBefore)) {
    items.push(...scriptItems.filter((i) => i.kind === 'var'));
  } else if (mode === 'top') {
    // A constant may be built from earlier ones; nothing else is a value up here.
    if (lineBefore.includes('=')) items.push(...scriptItems.filter((i) => i.kind === 'const'));
    items.push(...builtinItems(lineBefore, mode));
  } else {
    // The unit's locals, the file's own names, the controller's last check of every file, the stand's tags, the language.
    for (const l of localsAt(text, caret)) items.push({ label: l, insert: l, kind: 'local', detail: 'local · this unit', info: '' });
    items.push(...scriptItems, ...catalog.tags, ...builtinItems(lineBefore, mode));
  }
  return finish({ from, to: caret, prefix, mode: 'name', items: filterItems(prefix, items) }, explicit);
}

/** Nothing to show when there are no matches, or when the one match is exactly what is typed. */
function finish(result, explicit) {
  if (!result.items.length) return null;
  if (!explicit && result.items.length === 1 && result.items[0].label === result.prefix) return null;
  return result;
}

/**
 * The text to put in for an accepted item, given the character after the caret:
 * accepting `open(` in front of an existing `(` must not make `open((`, nor
 * `setpoint=` in front of an `=`.
 */
export function acceptText(item, nextChar = '') {
  const t = item.insert;
  if (nextChar === '(' && t.endsWith('()')) return t.slice(0, -2);
  if (nextChar === '(' && t.endsWith('(')) return t.slice(0, -1);
  if (nextChar === '=' && t.endsWith('=')) return t.slice(0, -1);
  return t;
}
