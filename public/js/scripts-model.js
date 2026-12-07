/* scripts-model.js — the pure parts of StandScript on the screen.
 *
 * No DOM and no network: the sidebar (chrome.js), the COPV Press Tool
 * (copv-press-script.js) and the Scripts tab (scripts-tab.js) draw from these,
 * and scripts-model.test.js exercises them.
 */

/** A file name GC will read, write or send: a bare `<name>.py`, nothing that climbs or hides. */
export const validScriptName = (name) =>
  typeof name === 'string' && /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,80}\.py$/.test(name) && !name.includes('..');

// ------------------------------------------------------------- navigation ----

/** Whether the connected driver runs scripts: some node reports the `scripts` capability (the cRIO drivers). */
export const scriptsCapable = (state) => Boolean(state?.nodes?.some((n) => Array.isArray(n.caps) && n.caps.includes('scripts')));

/** The Scripts page's nav entry. Added in code when the capability is there, so no stand config has to name it. */
export const SCRIPTS_NAV = { id: 'scripts', label: 'Scripts', href: '/scripts.html', icon: 'code' };

/**
 * The header's nav pages: the stand config's, plus Scripts after Data and before
 * Config when the driver supports scripts. Never on a spectator window (it is
 * view-only and has no route to the program) and never twice (a config that
 * already lists it keeps its own entry).
 */
export function navPages(pages = [], state, { spectator = false } = {}) {
  if (spectator || !scriptsCapable(state) || pages.some((p) => p.id === 'scripts')) return pages;
  const config = pages.findIndex((p) => p.id === 'config');
  const data = pages.findIndex((p) => p.id === 'data');
  const at = config >= 0 ? config : data >= 0 ? data + 1 : pages.length;
  return [...pages.slice(0, at), SCRIPTS_NAV, ...pages.slice(at)];
}

// ------------------------------------------------------------ sequences ----

/**
 * The sequences an operator can start: the stand config's autosequences (JSON
 * timelines, which the controller also runs) plus the script sequences the
 * controller reports. A script sequence never shadows a config one: the
 * controller would have refused a bundle where they collide, so this is only
 * for a page that got a half-updated pair.
 */
export function mergeSequences(autosequences = [], scriptSequences = []) {
  const ids = new Set(autosequences.map((s) => s.id));
  return [
    ...autosequences.map((s) => ({ ...s, source: s.source || 'timeline' })),
    ...scriptSequences.filter((s) => !ids.has(s.id)).map((s) => ({ ...s, source: 'script' })),
  ];
}

/** Sequences that get a button: hidden ones are honoured. */
export const visibleSequences = (merged) => merged.filter((s) => !s.hidden);

/** What the sidebar's list is made of, so it is rebuilt when (and only when) that changes. */
export const sequenceSignature = (visible) =>
  visible.map((s) => [s.id, s.name, s.style, s.keybind || '', s.confirm ? 1 : 0, s.requiresArm === false ? 0 : 1, s.duration ?? ''].join('|')).join('\n');

/**
 * The hold point a running sequence is at, with the token to answer it, or
 * null. A blocking gate also holds the clock but is answered by the stand, not
 * the operator, so it has no token and no button.
 */
export function holdPoint(sequence) {
  const h = sequence?.running ? sequence.hold : null;
  if (!h || h.kind !== 'point' || typeof h.token !== 'string' || !h.token) return null;
  return { token: h.token, label: h.label || 'Hold point', waited: h.waited ?? 0 };
}

/** One line for what a running sequence is doing, from the telemetry block. */
export function sequenceStatusLine(sequence) {
  if (!sequence?.running) return '';
  if (sequence.hold) {
    const h = sequence.hold;
    return h.kind === 'point'
      ? `HOLD · ${h.label}`
      : `HOLD · ${h.label} · ${(h.waited ?? 0).toFixed(1)}${h.timeout ? ` / ${h.timeout}` : ''} s`;
  }
  if (sequence.source === 'script' && sequence.waiting) return `${sequence.waiting}${sequence.line ? ` · line ${sequence.line}` : ''}`;
  return '';
}

// ---------------------------------------------------------- diagnostics ----

/** `file:line:col: severity: message`, the checker's own line format. */
export function formatDiagnostic(d) {
  const where = d.line ? `${d.file}:${d.line}${d.col ? `:${d.col}` : ''}` : d.file;
  return `${where}: ${d.severity === 'warning' ? 'warning' : 'error'}: ${d.message}`;
}

/** Diagnostics grouped by file name; `stand.json` ones (config problems) are under that key. */
export function diagnosticsByFile(diagnostics = []) {
  const out = {};
  for (const d of diagnostics) (out[d.file || '?'] ??= []).push(d);
  for (const list of Object.values(out)) list.sort((a, b) => (a.line || 0) - (b.line || 0) || (a.col || 0) - (b.col || 0));
  return out;
}

/** 'ok' | 'warning' | 'error' for each file in `names`. A file with no diagnostics is ok. */
export function fileStatuses(names, diagnostics = []) {
  const by = diagnosticsByFile(diagnostics);
  const out = {};
  for (const name of names) {
    const list = by[name] || [];
    out[name] = list.some((d) => d.severity !== 'warning') ? 'error' : list.length ? 'warning' : 'ok';
  }
  return out;
}

/** Counts for the header of the diagnostics list. */
export function countDiagnostics(diagnostics = []) {
  const warnings = diagnostics.filter((d) => d.severity === 'warning').length;
  return { errors: diagnostics.length - warnings, warnings };
}

// --------------------------------------------------------- sync, params ----

/**
 * What to say about the controller's copy of the program, from the sync
 * entries (`program.sync` in telemetry, `sync` from /api/scripts): one per node.
 * `kind` is the colour: ok, warn (differs, waiting for disarm / idle), error
 * (refused).
 */
export function describeSync(entries = []) {
  const live = entries.filter((e) => e && e.state);
  if (!live.length) return { kind: 'idle', text: 'No controller to sync with' };
  const refused = live.find((e) => e.refused);
  if (refused) return { kind: 'error', text: `Refused by ${refused.node}: ${refused.reason}` };
  const differs = live.find((e) => e.state === 'differs');
  if (differs) return { kind: 'warn', text: `Differs on ${differs.node}: ${differs.reason || 'not yet sent'}` };
  return { kind: 'ok', text: 'In sync with the controller' };
}

/** Why a typed parameter value cannot be sent, or null. The controller checks too; this saves a round trip. */
export function paramProblem(def, value) {
  const v = typeof value === 'string' ? (value.trim() === '' ? NaN : Number(value)) : value;
  if (!Number.isFinite(v)) return 'enter a number';
  if (def?.min != null && v < def.min) return `at least ${def.min}`;
  if (def?.max != null && v > def.max) return `at most ${def.max}`;
  return null;
}

/** Rules, @when and trips from telemetry as sorted rows for the live column. */
export function ruleRows(rules = {}) {
  return Object.entries(rules)
    .map(([name, r]) => ({ name, ...r }))
    .sort((a, b) => (a.kind === 'trip') - (b.kind === 'trip') || String(a.file).localeCompare(String(b.file)) || (a.line || 0) - (b.line || 0));
}

/** The label of a rule row: a trip's key is `trip:<name>`. */
export const ruleLabel = (row) => (row.kind === 'trip' ? row.name.replace(/^trip:/, '') : row.name);

/** The one word under a rule's name: what its `true` means differs by kind (PROTOCOL 4.1). */
export function ruleState(row) {
  if (row.fault) return { text: 'FAULT', kind: 'error' };
  if (row.kind === 'trip') return row.true ? { text: 'TRUE', kind: 'warn' } : { text: 'false', kind: 'idle' };
  if (row.enabled === false) return { text: 'off', kind: 'idle' };
  if (row.kind === 'when') return row.true ? { text: 'condition holds', kind: 'warn' } : { text: 'waiting', kind: 'idle' };
  return row.true ? { text: 'acting', kind: 'warn' } : { text: 'idle', kind: 'idle' };
}

/** A variable or parameter value for display. */
export function fmtScriptValue(v) {
  if (v === null || v === undefined) return 'n/a';
  if (typeof v === 'boolean') return v ? 'True' : 'False';
  if (typeof v === 'number') return Number.isInteger(v) ? String(v) : String(Number(v.toFixed(4)));
  return String(v);
}

// --------------------------------------------------------------- editor ----

/** How many digits the line-number gutter needs. */
export const gutterDigits = (text) => String(Math.max(1, text.split('\n').length)).length;

/** The text with line numbers for the gutter: "1\n2\n3". */
export const gutterText = (text) => Array.from({ length: Math.max(1, text.split('\n').length) }, (_, i) => i + 1).join('\n');

/** Character offset of the start of a 1-based line. */
export function lineStart(text, line) {
  let pos = 0;
  for (let n = 1; n < line; n++) {
    const nl = text.indexOf('\n', pos);
    if (nl < 0) return text.length;
    pos = nl + 1;
  }
  return pos;
}

export const INDENT = '    ';

/**
 * Tab and Shift+Tab in a plain textarea. With no selection, Tab inserts an
 * indent (to the next multiple of four) and Shift+Tab takes one off the line;
 * with a selection that spans lines, every touched line is indented or
 * outdented. Returns the new text and selection.
 */
export function indentEdit(text, start, end, shift) {
  const lineBegin = text.lastIndexOf('\n', start - 1) + 1;
  const multi = text.slice(start, end).includes('\n');
  if (!shift && start === end) {
    const col = start - lineBegin;
    const pad = ' '.repeat(INDENT.length - (col % INDENT.length));
    return { text: text.slice(0, start) + pad + text.slice(end), start: start + pad.length, end: start + pad.length };
  }
  if (!multi && start !== end && !shift) {
    // One partial line selected: replace the selection with an indent, as most editors do.
    return { text: text.slice(0, start) + INDENT + text.slice(end), start: start + INDENT.length, end: start + INDENT.length };
  }
  // Whole lines from the one holding `start` to the one holding `end`
  // (a selection that ends at a line's very start does not touch that line).
  const lastChar = end > start && text[end - 1] === '\n' ? end - 1 : end;
  const blockEnd = text.indexOf('\n', lastChar) < 0 ? text.length : text.indexOf('\n', lastChar);
  const lines = text.slice(lineBegin, blockEnd).split('\n');
  let firstDelta = 0;
  let total = 0;
  const changed = lines.map((ln, i) => {
    let out = ln;
    if (!shift) out = INDENT + ln;
    else {
      const m = /^( {1,4}|\t)/.exec(ln);
      if (m) out = ln.slice(m[0].length);
    }
    const delta = out.length - ln.length;
    if (i === 0) firstDelta = delta;
    total += delta;
    return out;
  });
  const next = text.slice(0, lineBegin) + changed.join('\n') + text.slice(blockEnd);
  const newStart = Math.max(lineBegin, start + firstDelta);
  return { text: next, start: newStart, end: Math.max(newStart, end + total) };
}

/** A line's code with a trailing comment cut off (a `#` inside a string is not a comment). */
function stripComment(line) {
  let quote = '';
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) { if (ch === '\\') i++; else if (ch === quote) quote = ''; }
    else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '#') return line.slice(0, i);
  }
  return line;
}

/** After one of these a block has ended: the next line belongs to the enclosing one. */
const BLOCK_END = /^(return|pass|break|continue)\b/;

/**
 * The indent for the line Enter makes at `pos`: the current line's, plus one
 * level when the line ends in a colon (a trailing comment does not count), minus
 * one when the line is a `return`, `pass`, `break` or `continue` (the block is
 * over, so the next line belongs to the one around it).
 */
export function enterIndent(text, pos) {
  const lineBegin = text.lastIndexOf('\n', pos - 1) + 1;
  const before = text.slice(lineBegin, pos);
  const lead = /^[ \t]*/.exec(before)[0];
  const code = stripComment(before).trimEnd();
  if (code.endsWith(':')) return lead + INDENT;
  if (BLOCK_END.test(code.trimStart())) return outdent(lead);
  return lead;
}

/** One indent level off a run of leading whitespace (a stray partial level goes first). */
function outdent(lead) {
  if (lead.endsWith('\t')) return lead.slice(0, -1);
  const width = lead.length;
  return ' '.repeat(Math.max(0, width - (width % INDENT.length || INDENT.length)));
}

/** Enter: replace the selection with a line break and the indent `enterIndent` gives at its start. */
export function newlineEdit(text, start, end) {
  const ins = `\n${enterIndent(text, start)}`;
  const at = start + ins.length;
  return { text: text.slice(0, start) + ins + text.slice(end), start: at, end: at };
}

/**
 * Backspace with the caret in a line's leading spaces deletes back to the
 * previous indent stop (a multiple of four), not one space. Returns null when
 * it is an ordinary Backspace (a selection, text before the caret, column 0),
 * which the editor leaves to the browser.
 */
export function backspaceEdit(text, start, end) {
  if (start !== end || start === 0) return null;
  const lineBegin = text.lastIndexOf('\n', start - 1) + 1;
  const col = start - lineBegin;
  if (col === 0 || !/^ +$/.test(text.slice(lineBegin, start))) return null;
  const drop = col % INDENT.length || INDENT.length;
  return { text: text.slice(0, start - drop) + text.slice(end), start: start - drop, end: start - drop };
}

// ------------------------------------------------------------ highlight ----

const KEYWORDS = new Set(['def', 'if', 'elif', 'else', 'for', 'while', 'in', 'not', 'and', 'or', 'return', 'break', 'continue',
  'with', 'global', 'pass', 'True', 'False', 'None', 'from', 'import']);

/**
 * A very small syntax colouring: comments, strings, numbers, keywords and
 * decorators, as [{text, cls}] segments for a <pre> overlay. It is deliberately
 * not a parser; the checker is the authority on what the file means.
 */
export function highlightLine(line) {
  const out = [];
  const push = (text, cls) => { if (text) out.push({ text, cls }); };
  let i = 0;
  while (i < line.length) {
    const rest = line.slice(i);
    let m;
    if (rest[0] === '#') { push(rest, 'c'); break; }
    if ((m = /^f?("(?:[^"\\]|\\.)*"?|'(?:[^'\\]|\\.)*'?)/.exec(rest))) { push(m[0], 's'); i += m[0].length; continue; }
    if ((m = /^@[A-Za-z_]\w*/.exec(rest))) { push(m[0], 'd'); i += m[0].length; continue; }
    if ((m = /^\d+(?:\.\d+)?/.exec(rest))) { push(m[0], 'n'); i += m[0].length; continue; }
    if ((m = /^[A-Za-z_]\w*/.exec(rest))) { push(m[0], KEYWORDS.has(m[0]) ? 'k' : ''); i += m[0].length; continue; }
    push(rest[0], '');
    i += 1;
  }
  return out;
}
