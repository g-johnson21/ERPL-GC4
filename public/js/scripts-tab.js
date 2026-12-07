/* scripts-tab.js — the Scripts page's workspace (docs/crio/SCRIPTING.md section 9).
 *
 * Three columns, left to right:
 *   FILES   every `scripts/<stand>/*.py`, a status dot each (ok / warning / error)
 *   EDITOR  script-editor.js: line numbers, syntax colour, notebook cells (`# %%`),
 *           completion, indentation, Ctrl+S to save; the checker's diagnostics
 *           underneath, each one a link to its line
 *   ONLINE  what the controller says it is doing right now: the running
 *           sequence and its current line, every rule and trip and whether its
 *           condition is true, variables, parameters (editable within their
 *           limits), faults with file and line, and whether the controller has
 *           this program (in sync / differs / refused, and why)
 *
 * Nothing here decides anything: the server saves, the controller checks and
 * runs. This page sends text and shows what came back. Pure logic lives in
 * scripts-model.js, script-complete.js and script-cells.js (tested there).
 *
 * ESCAPE IS ABORT, as on every page. The editor never handles Escape (see
 * script-editor.js), so the station-wide handler in chrome.js sees it from
 * inside the textarea and the completion popup too.
 */
import { bus } from './bus.js';
import { el, clear, toast, promptAction } from './util.js';
import {
  validScriptName, fileStatuses, diagnosticsByFile, countDiagnostics, describeSync, paramProblem,
  ruleRows, ruleLabel, ruleState, fmtScriptValue, sequenceStatusLine,
} from './scripts-model.js';
import { createScriptEditor } from './script-editor.js';
import { buildCatalog } from './script-complete.js';

const CHECK_DEBOUNCE_MS = 700;      // quiet time after typing before the draft is checked
const LIVE_MS = 250;                // the online column is redrawn at most this often

const NEW_FILE = [
  '"""A new StandScript file. Check it here, save it (Ctrl+S), and the controller takes it on the same',
  'rules as a config change: never into ABORT or a running sequence."""',
  'from standscript import *',
  '',
  '',
].join('\n');

/** JSON over fetch for the routes the tab uses; a network failure becomes {ok:false}. */
async function api(method, path, body) {
  try {
    const res = await fetch(path, {
      method, headers: { 'Content-Type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    if (res.status === 401) { bus.toLogin(); return { ok: false, error: 'PIN required' }; }
    return await res.json();
  } catch (err) {
    return { ok: false, error: `Could not reach the server: ${err.message}` };
  }
}

/** What /api/scripts says, or null. The Scripts page asks once at boot to say whether this stand runs scripts at all. */
export async function loadScriptsInfo() {
  try {
    const res = await fetch('/api/scripts', { cache: 'no-store' });
    return res.ok ? await res.json() : null;
  } catch { return null; }
}

export function createScriptsTab() {
  const S = {
    status: null,                 // GET /api/scripts
    buffers: new Map(),           // name -> { text, saved, external }
    current: null,
    draftCheck: null,             // the checker's verdict on the buffers while any is unsaved
    checkSeq: 0,
    lastRev: -1,
    refreshing: false,
    unsub: null,
    timer: null,
    liveAt: 0,
    rows: null,                   // the DOM nodes of the three columns (rows.editor is the editor widget)
    liveLine: 0,                  // the line the editor's running-line bar is on
    catalogKey: null,             // what the completion catalog was built from
    catalog: null,
  };

  // ------------------------------------------------------------ data ----

  const dirty = (name) => { const b = S.buffers.get(name); return Boolean(b && b.text !== b.saved); };
  const anyDirty = () => [...S.buffers.keys()].some(dirty);
  const running = () => Boolean(bus.state?.sequence?.running);

  /** The diagnostics on screen: the draft check while something is unsaved, else the last check of what is on disk. */
  function diagnostics() {
    const refusal = S.status?.sync?.find((s) => s.refusal)?.refusal;
    if (anyDirty() && S.draftCheck) return S.draftCheck.diagnostics || [];
    if (S.status?.check?.diagnostics?.length) return S.status.check.diagnostics;
    return refusal?.diagnostics || [];
  }
  const verdict = () => (anyDirty() && S.draftCheck ? S.draftCheck : S.status?.check ?? null);

  async function refresh() {
    if (S.refreshing) return;
    S.refreshing = true;
    try {
      const status = await api('GET', '/api/scripts');
      if (status.available === undefined) return;
      S.status = status;
      S.lastRev = status.rev ?? 0;
      const names = new Set(status.files.map((f) => f.name));
      for (const f of status.files) {
        const b = S.buffers.get(f.name);
        if (!b) S.buffers.set(f.name, { text: f.source, saved: f.source, external: false });
        else if (b.saved !== f.source) {
          // Changed on disk (another editor, git). An unsaved buffer keeps the text being typed.
          b.external = b.text !== f.source;
          if (!b.external) b.text = f.source;
          b.saved = f.source;
        }
      }
      // A file that vanished from disk stays only while it holds unsaved text (a new file).
      for (const [name, b] of [...S.buffers]) if (!names.has(name) && b.text === b.saved) S.buffers.delete(name);
      if (!S.current || !S.buffers.has(S.current)) S.current = [...S.buffers.keys()].sort()[0] ?? null;
      if (S.rows) { drawFiles(); drawEditor(false); drawDiagnostics(); drawLive(true); }
    } finally { S.refreshing = false; }
  }

  let checkTimer = null;
  function scheduleCheck() {
    clearTimeout(checkTimer);
    checkTimer = setTimeout(runCheck, CHECK_DEBOUNCE_MS);
  }

  /** Check the text in the editor (all files, saved or not) without saving anything. */
  async function runCheck({ manual = false } = {}) {
    const mine = ++S.checkSeq;
    const files = Object.fromEntries([...S.buffers].map(([n, b]) => [n, b.text]));
    setStatusText('Checking…');
    const res = await api('POST', '/api/scripts/check', { files });
    if (mine !== S.checkSeq) return;
    if (res.ok === false) { setStatusText(res.error); return; }
    S.draftCheck = res;
    if (!anyDirty()) S.status = { ...S.status, check: res };
    drawFiles(); drawDiagnostics(); drawEditorMarks();
    if (manual) toast(res.valid ? 'Scripts check clean' : `${countDiagnostics(res.diagnostics).errors} problem(s) found`, res.valid ? 'ok' : 'error', 2500);
  }

  async function save() {
    const name = S.current;
    const buf = name && S.buffers.get(name);
    if (!buf) return;
    if (running()) { toast('A sequence is running: scripts cannot be saved until it ends', 'error'); return; }
    if (!dirty(name) && !buf.external) { toast('Nothing to save', 'info', 1500); return; }
    setStatusText('Saving…');
    const res = await api('PUT', `/api/scripts/${encodeURIComponent(name)}`, { source: buf.text });
    if (!res.ok) { toast(res.error || 'Save failed', 'error', 6000); setStatusText(res.error || 'Save failed'); return; }
    buf.saved = buf.text;
    buf.external = false;
    S.draftCheck = res.check || null;
    await refresh();
    // "Saved" is not "applied": say what the controller did with it.
    const sync = describeSync(res.sync || []);
    const errors = countDiagnostics(res.check?.diagnostics).errors;
    if (sync.kind === 'ok') toast(`${name} saved · ${sync.text.toLowerCase()}`, 'ok', 3000);
    else if (sync.kind === 'error' || errors) toast(`${name} saved, but NOT applied: ${sync.kind === 'error' ? sync.text : `${errors} problem(s) in the scripts`}`, 'error', 7000);
    else toast(`${name} saved, not yet applied: ${sync.text}`, 'warn', 6000);
    drawEditor(false);
  }

  async function newFile() {
    const typed = await promptAction({ title: 'New script file', label: 'File name', placeholder: 'interlocks.py', confirmLabel: 'Create' });
    if (!typed) return;
    const name = /\.py$/i.test(typed) ? typed : `${typed}.py`;
    if (!validScriptName(name)) { toast('Use letters, digits, _ - . and end in .py', 'error'); return; }
    if (S.buffers.has(name)) { toast(`${name} already exists`, 'error'); return; }
    S.buffers.set(name, { text: NEW_FILE, saved: '', external: false });
    S.current = name;
    drawFiles(); drawEditor(true); scheduleCheck();
  }

  function revert() {
    const b = S.buffers.get(S.current);
    if (!b) return;
    b.text = b.saved; b.external = false;
    drawEditor(true); scheduleCheck();
  }

  function select(name, line) {
    if (!S.buffers.has(name)) return;
    S.current = name;
    drawFiles(); drawEditor(true);
    if (line) jumpTo(line);
  }

  function jumpTo(line) { S.rows?.editor.jumpTo(line); }

  // ----------------------------------------------------------- layout ----

  function build() {
    const files = el('ul.sc-list');
    const diag = el('div.sc-diags');
    const statusText = el('span.sc-status');
    const nameLabel = el('span.sc-name');
    const dirtyDot = el('span.sc-dirty.hidden', { title: 'Unsaved changes', text: 'Unsaved' });
    const saveBtn = el('button.btn.accent.sm', { text: 'Save', title: 'Save this file (Ctrl+S)', onclick: save });
    const revertBtn = el('button.btn.sm', { text: 'Revert', title: 'Discard unsaved changes to this file', onclick: revert });
    const checkBtn = el('button.btn.sm', { text: 'Check', title: 'Run the checker on what is in the editor', onclick: () => runCheck({ manual: true }) });
    const note = el('div.sc-note.hidden');

    const editor = createScriptEditor({
      onSave: save,
      onChange: (text) => {
        const b = S.buffers.get(S.current);
        if (!b) return;
        b.text = text;
        drawFiles(); updateToolbar();
        scheduleCheck();
      },
      getCompletionContext: () => ({ catalog: completionCatalog() }),
    });

    const cellsBtn = (text, title, onclick) => el('button.btn.sm.ghost', { text, title, onclick });
    const live = el('aside.sc-live.cfg-pane.insp');
    const root = el('div.sc', {},
      // Files | editor | online view: each its own surface (STYLE_GUIDE §5 Config).
      el('aside.sc-files.cfg-pane', {},
        el('div.cfg-pane-head', {}, el('span.eyebrow', { text: 'Files' }),
          el('div.end', {}, el('button.btn.sm.ghost', { text: '+ New', title: 'Create a script file', onclick: newFile }))),
        files,
        el('div.sc-dir#sc-dir')),
      el('section.sc-main.cfg-pane.canvas', {},
        el('div.cfg-pane-head.sc-toolbar', {}, nameLabel, dirtyDot, statusText, el('span.sc-grow'),
          cellsBtn('+ Cell', 'Start a new cell here: inserts a `# %%` line (Ctrl+Shift+Enter)', () => editor.insertCell()),
          cellsBtn('Collapse all', 'Collapse every cell', () => editor.foldAll(true)),
          cellsBtn('Expand all', 'Expand every cell', () => editor.foldAll(false)),
          checkBtn, revertBtn, saveBtn),
        note,
        editor.root,
        diag),
      live);
    S.rows = { root, files, editor, diag, statusText, nameLabel, dirtyDot, saveBtn, revertBtn, note, live };
    buildLive(live);
    return root;
  }

  /** Completion's names: the stand config's tags and the controller's last check of the scripts (rebuilt only when either changes). */
  function completionCatalog() {
    const summary = verdict()?.summary ?? S.status?.check?.summary ?? null;
    const key = `${bus.state?.configVersion ?? ''}|${summary ? JSON.stringify([summary.names, summary.sequences, summary.params, summary.vars, summary.consts]) : ''}`;
    if (S.catalogKey !== key) {
      S.catalogKey = key;
      S.catalog = buildCatalog({ config: bus.config, summary, names: summary?.names });
    }
    return S.catalog;
  }

  // ----------------------------------------------------------- drawing ----

  function setStatusText(text) { if (S.rows) S.rows.statusText.textContent = text || ''; }

  function drawFiles() {
    if (!S.rows) return;
    const names = [...S.buffers.keys()].sort();
    const status = fileStatuses(names, diagnostics());
    clear(S.rows.files);
    for (const name of names) {
      const sev = status[name];
      S.rows.files.append(el('li', {},
        el('button.sc-file', { class: name === S.current ? 'active' : '', title: `${name} · ${sev === 'ok' ? 'checks clean' : sev}`, onclick: () => select(name) },
          el('span.sc-file-name', { text: name }),
          dirty(name) ? el('span.sc-dirty', { title: 'Unsaved changes', text: 'Unsaved' }) : null,
          // The checker's verdict as a word in its colour; a clean file says nothing.
          sev === 'ok' ? null : el('span.sc-sev', { dataset: { sev }, text: sev === 'error' ? 'Error' : 'Warn' }))));
    }
    if (!names.length) S.rows.files.append(el('li.sc-empty', { text: S.status?.available === false ? 'This stand has no scripts folder.' : 'No script files yet. + New creates one.' }));
    const dir = S.rows.root.querySelector('#sc-dir');
    if (dir) dir.textContent = S.status?.dir ? S.status.dir : '';
    updateToolbar();
  }

  function updateToolbar() {
    const r = S.rows;
    if (!r) return;
    const b = S.buffers.get(S.current);
    r.nameLabel.textContent = S.current || 'No file';
    r.dirtyDot.classList.toggle('hidden', !dirty(S.current));
    r.saveBtn.disabled = !b || (!dirty(S.current) && !b.external) || running();
    r.saveBtn.title = running() ? 'A sequence is running: scripts cannot be saved until it ends' : 'Save this file (Ctrl+S)';
    r.revertBtn.disabled = !b || !dirty(S.current);
    const v = verdict();
    const c = countDiagnostics(diagnostics());
    r.statusText.textContent = !v ? '' : v.valid ? (c.warnings ? `${c.warnings} warning(s)` : 'Checks clean')
      : `${c.errors} error(s)${c.warnings ? `, ${c.warnings} warning(s)` : ''}`;
    r.statusText.dataset.kind = !v ? '' : v.valid ? (c.warnings ? 'warn' : 'ok') : 'error';
    r.note.classList.toggle('hidden', !b?.external);
    r.note.textContent = b?.external ? 'This file also changed on disk (another editor or git). Your edits are kept; saving overwrites the disk copy.' : '';
  }

  /** Put the current buffer in the editor (another file brings back its own history, folds and scroll). */
  function drawEditor() {
    const r = S.rows;
    if (!r) return;
    const b = S.buffers.get(S.current);
    r.editor.open(S.current ?? '', b ? b.text : '', { disabled: !b });
    drawEditorMarks();
    updateToolbar();
  }

  /** Diagnostics in the open file go on their real lines in the editor (a folded cell shows them on its header). */
  function drawEditorMarks() {
    const r = S.rows;
    if (!r) return;
    const mine = diagnosticsByFile(diagnostics())[S.current] || [];
    r.editor.setMarks({ diagnostics: mine.map((d) => ({ line: d.line, severity: d.severity })) });
  }

  function drawDiagnostics() {
    const r = S.rows;
    if (!r) return;
    clear(r.diag);
    const list = diagnostics();
    const c = countDiagnostics(list);
    const refusal = S.status?.sync?.find((s) => s.refusal)?.refusal;
    r.diag.append(el('div.cfg-pane-head.sc-diag-head', {},
      el('span.eyebrow', { text: 'Diagnostics' }),
      el('span.sc-diag-count', { text: list.length ? `${c.errors} error${c.errors === 1 ? '' : 's'} · ${c.warnings} warning${c.warnings === 1 ? '' : 's'}` : 'none' }),
      verdict()?.via ? el('span.sc-via', { text: `checked by the ${verdict().via === 'controller' ? 'controller' : 'local checker'}` }) : null));
    if (verdict()?.error && !list.length) r.diag.append(el('div.sc-diag.error', {}, el('span.sc-diag-msg', { text: verdict().error })));
    if (refusal && !anyDirty()) {
      r.diag.append(el('div.sc-diag.error', {}, el('span.sc-diag-msg', { text: `The controller refused this program: ${refusal.error}` })));
    }
    for (const d of list) {
      const known = S.buffers.has(d.file);
      r.diag.append(el('button.sc-diag', {
        class: d.severity === 'warning' ? 'warning' : 'error',
        title: known && d.line ? 'Jump to this line' : 'This is in the stand config, not in a script file',
        disabled: !known || !d.line,
        onclick: () => select(d.file, d.line),
      }, el('span.sc-diag-loc', { text: d.line ? `${d.file}:${d.line}${d.col ? `:${d.col}` : ''}` : d.file }),
      el('span.sc-diag-msg', { text: d.message })));
    }
    if (!list.length && verdict()?.valid) r.diag.append(el('div.sc-diag-ok', { text: 'The scripts check clean against this stand.' }));
  }

  // ------------------------------------------------------- online column ----

  function buildLive(host) {
    const sec = (id, title) => el('section.sc-sec', { id: `sc-${id}` }, el('div.sc-sec-head', {}, el('span.eyebrow', { text: title })), el('div.sc-sec-body'));
    host.append(
      el('div.cfg-pane-head', {}, el('span.eyebrow', { text: 'Online' }), el('span.sub', { text: 'the controller, live' })),
      el('div.sc-live-body', {},
        el('div.sc-sync#sc-sync'),
        sec('sequence', 'Sequence'),
        sec('rules', 'Rules and trips'),
        sec('vars', 'Variables'),
        sec('params', 'Parameters'),
        sec('faults', 'Faults')));
  }

  const body = (id) => S.rows.live.querySelector(`#sc-${id} .sc-sec-body`);

  /** Keep one row element per key, in order, so a parameter box being typed in is never rebuilt under the cursor. */
  function syncRows(host, keys, make) {
    host._rows ??= new Map();
    for (const [k, row] of [...host._rows]) if (!keys.includes(k)) { row.root.remove(); host._rows.delete(k); }
    keys.forEach((k, i) => {
      let row = host._rows.get(k);
      if (!row) { row = make(k); host._rows.set(k, row); }
      if (host.children[i] !== row.root) host.insertBefore(row.root, host.children[i] || null);
    });
    return host._rows;
  }

  function empty(host, text) {
    let e = host.querySelector(':scope > .sc-empty');
    if (text) { if (!e) { e = el('div.sc-empty'); host.append(e); } e.textContent = text; } else e?.remove();
  }

  function drawLive(force) {
    const r = S.rows;
    if (!r) return;
    const now = Date.now();
    if (!force && now - S.liveAt < LIVE_MS) return;
    S.liveAt = now;
    const st = bus.state;
    const prog = st?.program;

    // --- sync ---
    const sync = describeSync(prog?.sync ?? []);
    const syncHost = r.live.querySelector('#sc-sync');
    syncHost.dataset.kind = sync.kind;
    if (syncHost.textContent !== sync.text) syncHost.textContent = sync.text;
    const refusal = S.status?.sync?.find((s) => s.refusal);
    syncHost.title = refusal ? `${refusal.refusal.diagnostics?.length ?? 0} diagnostics, listed under the editor` : '';

    // --- sequence ---
    const seq = st?.sequence;
    const sb = body('sequence');
    if (seq?.running) {
      const lines = [
        el('div.sc-kv', {}, el('span.k', { text: seq.name }), el('span.v', { text: `T+${seq.t.toFixed(1)} s` })),
        seq.source === 'script' && seq.line
          ? el('button.sc-link', { text: `${seq.file}:${seq.line}`, title: 'Show this line', onclick: () => select(seq.file, seq.line) })
          : el('div.sc-faint', { text: seq.source === 'timeline' ? 'JSON timeline sequence' : '' }),
        el('div.sc-wait', { text: sequenceStatusLine(seq) || (seq.waiting ? seq.waiting : 'running') }),
        ...(seq.guards || []).map((g) => el('div.sc-guard', { dataset: { ok: String(g.ok) }, text: `guard · ${g.message}` })),
      ];
      const sig = lines.map((n) => n.textContent).join('|');
      if (sb.dataset.sig !== sig) { sb.dataset.sig = sig; clear(sb); sb.append(...lines); }
      markLive(seq);
    } else {
      if (sb.dataset.sig !== 'idle') { sb.dataset.sig = 'idle'; clear(sb); sb.append(el('div.sc-empty', { text: 'No sequence running.' })); }
      markLive(null);
    }

    // --- rules and trips ---
    const rb = body('rules');
    const rows = ruleRows(prog?.rules);
    const rrows = syncRows(rb, rows.map((x) => x.name), (key) => {
      const label = el('button.sc-link');
      const state = el('span.sc-state');
      const toggle = el('button.btn.sm.ghost', { text: 'off' });
      const root = el('div.sc-rule', {}, label, state, toggle);
      return { root, label, state, toggle };
    });
    for (const x of rows) {
      const row = rrows.get(x.name);
      const sstate = ruleState(x);
      row.label.textContent = ruleLabel(x);
      row.label.title = `${x.kind} · ${x.file}:${x.line}`;
      row.label.onclick = () => select(x.file, x.line);
      row.state.textContent = sstate.text;
      row.state.dataset.kind = sstate.kind;
      row.toggle.classList.toggle('hidden', x.kind === 'trip');
      row.toggle.textContent = x.enabled === false ? 'enable' : 'disable';
      row.toggle.title = 'Switch this rule on or off. The controller allows it while disarmed only.';
      row.toggle.onclick = () => bus.setRuleEnabled(x.name, x.enabled === false);
    }
    empty(rb, rows.length ? '' : 'No rules or trips in the running program.');

    // --- variables ---
    const vb = body('vars');
    const vars = Object.entries(prog?.vars ?? {});
    const vrows = syncRows(vb, vars.map(([k]) => k), () => {
      const k = el('span.k'); const v = el('span.v');
      return { root: el('div.sc-kv', {}, k, v), k, v };
    });
    for (const [k, v] of vars) { const row = vrows.get(k); row.k.textContent = k; row.v.textContent = fmtScriptValue(v); }
    empty(vb, vars.length ? '' : 'No variables.');

    // --- parameters ---
    const pb = body('params');
    const params = Object.entries(prog?.params ?? {});
    const defs = Object.fromEntries((verdict()?.summary?.params ?? S.status?.check?.summary?.params ?? []).map((p) => [p.name, p]));
    const prows = syncRows(pb, params.map(([k]) => k), (name) => paramRow(name));
    for (const [k, v] of params) {
      const row = prows.get(k);
      const def = defs[k];
      row.def = def;
      row.k.textContent = k;
      row.units.textContent = def?.units ? ` ${def.units}` : '';
      row.range.textContent = def && (def.min != null || def.max != null) ? `${def.min ?? '…'} – ${def.max ?? '…'}` : '';
      if (document.activeElement !== row.input && !row.editing) row.input.value = fmtScriptValue(v);
      row.current = v;
    }
    empty(pb, params.length ? '' : 'No parameters.');

    // --- faults ---
    const fb = body('faults');
    const faults = (prog?.faults ?? []).slice(-8).reverse();
    const sig = JSON.stringify(faults.map((f) => [f.unit, f.line, f.message, f.t]));
    if (fb.dataset.sig !== sig) {
      fb.dataset.sig = sig;
      clear(fb);
      for (const f of faults) {
        fb.append(el('button.sc-fault', { title: f.action ? `then: ${f.action}` : '', onclick: () => select(f.file, f.line) },
          el('span.sc-diag-loc', { text: f.file ? `${f.file}:${f.line}` : f.unit }), el('span.sc-diag-msg', { text: `${f.unit}: ${f.message}` })));
      }
      if (!faults.length) fb.append(el('div.sc-empty', { text: 'None.' }));
    }
    updateToolbar();
  }

  /** One parameter: name, an input, its limits. Enter or leaving the box sends it, inside the limits. */
  function paramRow(name) {
    const k = el('span.k');
    const units = el('span.sc-faint');
    const range = el('span.sc-faint.sc-range');
    const input = el('input.mono.sc-param', { type: 'text', inputmode: 'decimal', 'aria-label': `Parameter ${name}` });
    const row = { k, units, range, input, editing: false, def: null, current: null };
    const send = async () => {
      row.editing = false;
      const text = input.value.trim();
      if (Number(text) === row.current) { input.value = fmtScriptValue(row.current); return; }
      const problem = paramProblem(row.def, text);
      input.classList.toggle('invalid', Boolean(problem));
      if (problem) { toast(`${name}: ${problem}`, 'error', 3000); input.value = fmtScriptValue(row.current); input.classList.remove('invalid'); return; }
      const res = await bus.setParam(name, Number(text));
      if (!res.ok) input.value = fmtScriptValue(row.current);
    };
    input.addEventListener('input', () => { row.editing = true; input.classList.toggle('invalid', Boolean(paramProblem(row.def, input.value))); });
    // Enter sends. Escape is not handled here at all: it is ABORT, and it must reach the page.
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); input.blur(); } });
    input.addEventListener('blur', send);
    row.root = el('div.sc-param-row', {}, el('div.sc-param-name', {}, k, units), el('div.sc-param-edit', {}, input, range));
    return row;
  }

  /** The editor's own marker for the line the running sequence is on, when it is in the open file. */
  function markLive(seq) {
    const here = seq?.running && seq.source === 'script' && seq.file === S.current && seq.line > 0;
    const line = here ? seq.line : 0;
    if (line !== S.liveLine) { S.liveLine = line; S.rows.editor.setMarks({ live: line }); }
  }

  // ------------------------------------------------------------- mount ----

  /** Ctrl+S anywhere on the page saves the file (the browser's own "save page" is never wanted here). */
  function onPageKey(e) {
    // (The editor's own handler has already saved, and says so by preventing the default.)
    if (e.defaultPrevented) return;
    if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 's') { e.preventDefault(); save(); }
  }

  function onState() {
    const rev = bus.state?.program?.rev;
    if (rev !== undefined && rev !== S.lastRev && !S.refreshing) refresh();
    drawLive(false);
  }

  return {
    /** Build the tab into `panel`. Safe to call again on every tab switch. */
    mount(panel) {
      this.unmount();
      const root = build();
      panel.append(root);
      S.rows.editor.relayout();
      S.liveLine = 0;
      document.addEventListener('keydown', onPageKey);
      drawFiles(); drawEditor(true); drawDiagnostics(); drawLive(true);
      S.unsub = bus.on('state', onState);
      // The hold-time columns tick even between telemetry frames (a hold's wait).
      S.timer = setInterval(() => drawLive(false), 1000);
      refresh().then(() => { if (!S.status?.check && S.status?.available) runCheck(); else drawDiagnostics(); });
    },
    unmount() {
      S.unsub?.(); S.unsub = null;
      clearInterval(S.timer); S.timer = null;
      clearTimeout(checkTimer);
      S.rows?.editor.destroy();
      document.removeEventListener('keydown', onPageKey);
      S.rows = null;
    },
    /** Unsaved text, so the page can warn before leaving. */
    hasUnsaved: anyDirty,
  };
}
