/* script-editor.js — the StandScript editor widget: a textarea with line numbers,
 * syntax colour, notebook cells, completion and the keys a code editor has.
 *
 * ONE TEXTAREA. The editor stays a single editable text so selection, search and
 * clipboard work across the whole file. What you see is two layers sharing every
 * font and line metric: the textarea on top with transparent glyphs (it owns the
 * caret, selection and scrolling), and a coloured copy of its text behind it,
 * where the cell header bars and bands are painted. A `# %%` line is its own
 * header bar: the bar is drawn behind that line, so no line ever changes height
 * and line numbers, diagnostics, the running-line bar and completion all stay
 * aligned with the real lines. Collapsing a cell is the one thing a textarea
 * cannot do with CSS, so a folded cell's body is taken out of the textarea and
 * kept aside (script-cells.js); the file text is never changed by it, and saving
 * writes exactly the real text, markers included.
 *
 * UNDO. The editor keeps its own history (script-undo.js) instead of the
 * textarea's: assigning `.value` (every programmatic edit, and every fold) wipes
 * the native history, and execCommand is deprecated. Ctrl+Z / Ctrl+Y and the
 * browser's own undo commands are handled here, and every edit lands in the
 * history, typed or programmatic, folds included.
 *
 * ESCAPE IS ABORT. Nothing here handles Escape: not the textarea, not the
 * completion popup. The key goes to the station-wide handler in chrome.js as it
 * does everywhere (see script-keys.js, and its test).
 *
 * Pure logic is in script-cells.js, script-complete.js, script-keys.js,
 * script-scroll.js, script-undo.js and scripts-model.js (all unit-tested).
 */
import { el, icon } from './util.js';
import { tabZoom, cssRect } from './tab-zoom.js';
import { indentEdit, newlineEdit, backspaceEdit, highlightLine } from './scripts-model.js';
import {
  foldView, applyViewEdit, lineToViewRow, viewRowStart, rowOfOffset, insertCellMarker, remapOffset, viewToFullOffset,
  parseCells, cellLabel, cellAtLine, isCellMarker,
} from './script-cells.js';
import { completionsAt, acceptText } from './script-complete.js';
import { handleEditorKeydown } from './script-keys.js';
import { scrollForCaret, scrollForJump } from './script-scroll.js';
import { createUndoStack } from './script-undo.js';

const MARGIN_ROWS = 3;              // rows of context kept around the caret when scrolling
const POPUP_MAX_PX = 240;
const NAV_KEYS = new Set(['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End']);
const KIND_TAG = {
  valve: 'V', sensor: 'S', regulator: 'R', sequence: 'Q', function: 'ƒ', keyword: 'k', value: '◆', const: 'C', param: 'P',
  var: 'v', local: 'l', attr: '.', method: '.', kwarg: '=', decorator: '@',
};

/**
 * @param {object} o
 * @param {(text:string) => void} o.onChange      the real text changed (typed, undone, ...)
 * @param {() => void} o.onSave                   Ctrl+S
 * @param {() => object} o.getCompletionContext   { catalog } for completionsAt
 */
export function createScriptEditor({ onChange, onSave, getCompletionContext }) {
  const S = {
    key: null,
    full: '',                       // the file text (what is saved)
    folded: new Set(),              // first-line numbers of folded cells
    fv: foldView('', new Set()),    // what the textarea shows, and its row map
    docs: new Map(),                // key -> { stack, folded, scroll } for the files opened this session
    stack: createUndoStack(),
    lineH: 20,
    charW: 7.2,
    diags: [],                      // [{ line, severity }]
    live: 0,                        // 1-based line the running sequence is on
    pop: null,                      // the completion popup, while open
  };

  // ------------------------------------------------------------------ DOM ----

  const ta = el('textarea.sc-ta', {
    spellcheck: 'false', autocomplete: 'off', autocapitalize: 'off', wrap: 'off', 'aria-label': 'StandScript source',
  });
  const gutterInner = el('div.sc-gutter-inner');
  const gutter = el('div.sc-gutter', {}, gutterInner);
  const hlInner = el('div.sc-hl-inner');
  const hl = el('div.sc-hl', {}, hlInner);
  const measure = el('span.sc-measure', { 'aria-hidden': 'true', text: 'M'.repeat(40) });
  const code = el('div.sc-code', {}, hl, ta, measure);
  const root = el('div.sc-ed', {}, gutter, code);

  const liveMark = el('div.sc-mark.live');
  let marks = [];

  // --------------------------------------------------------------- state ----

  /** The state the undo history stores: real text, folds, and the caret as the textarea sees it. */
  const snapshot = () => ({ full: S.full, folded: [...S.folded], selStart: ta.selectionStart, selEnd: ta.selectionEnd });
  const kindOf = (inputType = '') => (/^insertText|^insertCompositionText/.test(inputType) ? 'type' : /^delete/.test(inputType) ? 'delete' : 'other');

  function measureMetrics() {
    const lh = parseFloat(getComputedStyle(ta).lineHeight);
    if (lh > 0) S.lineH = lh;
    const w = cssRect(measure).width / 40;
    if (w > 0) S.charW = w;
  }

  /** Make the textarea show `view`, keeping its scroll. */
  function setTextarea(view, start, end) {
    const top = ta.scrollTop;
    const left = ta.scrollLeft;
    ta.value = view;
    ta.setSelectionRange(start, end);
    ta.scrollTop = top;
    ta.scrollLeft = left;
  }

  /**
   * Something changed the text the textarea holds (typing, or an edit from code
   * that has already been put in it). Work out the real text, keep the folds
   * straight, record the state for undo, redraw, and tell the page.
   */
  function afterEdit(kind) {
    const view = ta.value;
    const r = applyViewEdit(S.full, S.folded, view);
    S.full = r.full;
    S.folded = r.folded;
    S.fv = foldView(S.full, S.folded);
    if (S.fv.view !== view) {
      // An edit that took apart a folded cell's first line: the cell is no longer folded, so
      // the view grew. Keep the caret on the same row.
      const row = rowOfOffset(view, ta.selectionEnd);
      const at = Math.min(viewRowStart(S.fv.view, row), S.fv.view.length);
      setTextarea(S.fv.view, at, at);
    }
    S.stack.record(snapshot(), kind, Date.now());
    render();
    onChange(S.full);
  }

  /** An edit made from code: {text, start, end} in view coordinates. */
  function edit(e, kind = 'other') {
    setTextarea(e.text, e.start, e.end);
    closePopup();
    afterEdit(kind);
    revealCaret();
  }

  function restore(st) {
    const changed = st.full !== S.full;
    S.full = st.full;
    S.folded = new Set(st.folded);
    S.fv = foldView(S.full, S.folded);
    setTextarea(S.fv.view, Math.min(st.selStart, S.fv.view.length), Math.min(st.selEnd, S.fv.view.length));
    closePopup();
    render();
    revealCaret();
    if (changed) onChange(S.full);
  }

  const undo = () => { const s = S.stack.undo(); if (s) restore(s); return true; };
  const redo = () => { const s = S.stack.redo(); if (s) restore(s); return true; };

  // --------------------------------------------------------------- drawing ----

  function render() {
    const { view, rows, cells, hasMarkers } = S.fv;
    root.classList.toggle('cells', hasMarkers);
    const lines = view.split('\n');
    const gfrag = document.createDocumentFragment();
    const hfrag = document.createDocumentFragment();
    const digits = String(Math.max(1, S.full.split('\n').length)).length;
    gutter.style.width = `${Math.max(2, digits) * 8 + 38}px`;
    lines.forEach((line, i) => {
      const row = rows[i];
      const cell = cells[row.cell];
      const head = hasMarkers && row.no === cell.first;
      const cls = ['sc-line'];
      const gcls = ['sc-gn'];
      if (hasMarkers) {
        const last = i === lines.length - 1 || rows[i + 1].cell !== row.cell;
        const mods = ['cell', head ? 'cell-top' : '', head && cell.marker ? 'cell-head' : '', last ? 'cell-end' : '', row.cell % 2 ? 'alt' : ''].filter(Boolean);
        cls.push(...mods);
        gcls.push(...mods);
      }
      const hrow = el('div', { class: cls.join(' ') });
      if (hasMarkers && head && cell.marker) {
        const m = /^(#\s*%%)(.*)$/.exec(line);
        hrow.append(el('span.tk-cm', { text: m[1] }), el('span.tk-ct', { text: m[2] }));
        if (!m[2].trim()) hrow.append(el('span.sc-cell-ghost', { text: ` ${cellLabel(cell, cell.index + (cells[0].marker ? 1 : 0))}` }));
      } else {
        const segs = highlightLine(line);
        if (!segs.length) hrow.append(document.createTextNode('​'));       // keeps an empty line its height
        for (const s of segs) hrow.append(s.cls ? el('span', { class: `tk-${s.cls}`, text: s.text }) : document.createTextNode(s.text));
      }
      const grow = el('div', { class: gcls.join(' ') });
      if (hasMarkers && head && cell.last > cell.first) {
        const shut = row.hidden > 0;
        grow.append(el('button.sc-fold', {
          type: 'button', tabindex: '-1', html: icon(shut ? 'chevronRight' : 'chevronDown', 12),
          title: shut ? `Expand this cell (${row.hidden} line${row.hidden === 1 ? '' : 's'} hidden)` : 'Collapse this cell',
          'aria-expanded': String(!shut),
          onclick: () => toggleFold(cell.first),
          // Keep the caret where it is: a click on the gutter must not take focus from the text.
          onmousedown: (e) => e.preventDefault(),
        }));
        if (shut) hrow.append(el('span.sc-folded', { text: `⋯ ${row.hidden} line${row.hidden === 1 ? '' : 's'}` }));
      }
      grow.append(el('span.sc-gno', { text: String(row.no) }));
      hfrag.append(hrow);
      gfrag.append(grow);
    });
    gutterInner.replaceChildren(gfrag);
    hlInner.replaceChildren(liveMark, hfrag);
    marks = [];
    drawMarks();
    syncScroll();
  }

  function drawMarks() {
    for (const m of marks) m.remove();
    marks = [];
    const { rows } = S.fv;
    const seen = new Set();
    for (const d of S.diags) {
      if (!d.line) continue;
      const row = lineToViewRow(rows, d.line);
      const key = `${row}|${d.severity}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const m = el('div.sc-mark', { dataset: { sev: d.severity === 'warning' ? 'warning' : 'error' }, style: { top: `${row * S.lineH}px` } });
      hlInner.insertBefore(m, hlInner.firstChild);
      marks.push(m);
    }
    const here = S.live > 0;
    liveMark.style.display = here ? 'block' : 'none';
    if (here) liveMark.style.top = `${lineToViewRow(rows, S.live) * S.lineH}px`;
  }

  function syncScroll() {
    hlInner.style.transform = `translate(${-ta.scrollLeft}px, ${-ta.scrollTop}px)`;
    gutterInner.style.transform = `translateY(${-ta.scrollTop}px)`;
  }

  // ------------------------------------------------------------- scrolling ----

  /** The caret's row: the end of the selection that moves. */
  const caretRow = () => rowOfOffset(ta.value, ta.selectionDirection === 'backward' ? ta.selectionStart : ta.selectionEnd);

  /** Scroll so the caret line is visible with a few lines of margin. */
  function revealCaret() {
    const next = scrollForCaret({
      scrollTop: ta.scrollTop, viewportH: ta.clientHeight, row: caretRow(), lineH: S.lineH, margin: MARGIN_ROWS, contentH: ta.scrollHeight,
    });
    if (next !== ta.scrollTop) ta.scrollTop = next;
    syncScroll();
    if (S.pop) placePopup();
  }

  // ----------------------------------------------------------------- folds ----

  function setFolds(next) {
    const oldView = S.fv.view;
    const oldRows = S.fv.rows;
    const caret = ta.selectionEnd;
    S.folded = next;
    S.fv = foldView(S.full, S.folded);
    const at = remapOffset(oldView, oldRows, S.fv.view, S.fv.rows, caret);
    setTextarea(S.fv.view, at, at);
    S.folded = S.fv.folded;
    S.stack.record(snapshot(), 'other', Date.now());
    closePopup();
    render();
    revealCaret();
  }

  function toggleFold(first) {
    const next = new Set(S.folded);
    if (next.has(first)) next.delete(first); else next.add(first);
    setFolds(next);
  }

  function foldAll(shut) {
    const { cells } = parseCells(S.full);
    setFolds(shut ? new Set(cells.filter((c) => c.last > c.first).map((c) => c.first)) : new Set());
  }

  // ------------------------------------------------------------ completion ----

  /** Where the caret is on screen, for the popup. */
  function caretXY() {
    const r = cssRect(ta);
    const lineBegin = ta.value.lastIndexOf('\n', ta.selectionEnd - 1) + 1;
    let col = 0;
    for (const ch of ta.value.slice(lineBegin, ta.selectionEnd)) col += ch === '\t' ? 4 - (col % 4) : 1;
    const padLeft = parseFloat(getComputedStyle(ta).paddingLeft) || 0;
    return {
      x: r.left + padLeft + col * S.charW - ta.scrollLeft,
      yTop: r.top + caretRow() * S.lineH - ta.scrollTop,
      yBottom: r.top + (caretRow() + 1) * S.lineH - ta.scrollTop,
    };
  }

  function placePopup() {
    const p = S.pop;
    if (!p) return;
    const { x, yTop, yBottom } = caretXY();
    const r = cssRect(ta), z = tabZoom();
    if (yBottom < r.top || yTop > r.bottom) { closePopup(); return; }       // the caret scrolled out of view
    const h = Math.min(POPUP_MAX_PX, p.list.scrollHeight + 2);
    const below = window.innerHeight / z - yBottom;
    p.el.style.maxHeight = `${POPUP_MAX_PX}px`;
    p.el.style.left = `${Math.max(4, Math.min(x, window.innerWidth / z - p.el.offsetWidth - 8))}px`;
    p.el.style.top = below >= h + 8 || below >= yTop ? `${yBottom + 2}px` : `${Math.max(4, yTop - h - 2)}px`;
  }

  function drawPopup() {
    const p = S.pop;
    p.list.replaceChildren(...p.items.map((it, i) => el('div.sc-pop-item', {
      role: 'option', 'aria-selected': String(i === p.sel), class: i === p.sel ? 'sel' : '',
      // mousedown is stopped so the textarea keeps focus; the click then accepts.
      onmousedown: (e) => { e.preventDefault(); },
      onclick: () => { p.sel = i; acceptCompletion(); ta.focus(); },
    }, el('span.sc-pop-kind', { dataset: { kind: it.kind }, text: KIND_TAG[it.kind] || '·' }),
    el('span.sc-pop-label', { text: it.label }),
    el('span.sc-pop-detail', { text: it.info ? `${it.detail} · ${it.info}` : it.detail }))));
    p.list.children[p.sel]?.scrollIntoView({ block: 'nearest' });
    placePopup();
  }

  function closePopup() {
    if (!S.pop) return;
    S.pop.el.remove();
    S.pop = null;
  }

  /** What completion says for the caret now, with the caret taken in the real file text. */
  function completionNow(explicit) {
    if (ta.selectionStart !== ta.selectionEnd) return null;
    const at = viewToFullOffset(S.full, S.fv.rows, ta.value, ta.selectionEnd);
    return completionsAt(S.full, at, getCompletionContext?.() ?? {}, { explicit });
  }

  /** Open or refresh the popup for the caret, or close it when there is nothing to offer. */
  function updatePopup({ explicit = false, keepOnlyIfSame = false } = {}) {
    const res = completionNow(explicit);
    if (!res) { closePopup(); return; }
    const from = ta.selectionEnd - res.prefix.length;
    if (keepOnlyIfSame && (!S.pop || S.pop.from !== from)) { closePopup(); return; }
    const same = S.pop && S.pop.from === from;
    if (!S.pop) {
      const list = el('div.sc-pop-list', { role: 'listbox' });
      const pop = el('div.sc-pop', {}, list);
      pop.addEventListener('mousedown', (e) => e.preventDefault());
      document.body.append(pop);
      S.pop = { el: pop, list, items: [], sel: 0, from, explicit };
    }
    const p = S.pop;
    p.explicit = p.explicit || explicit;
    p.items = res.items;
    p.from = from;
    p.prefix = res.prefix;
    if (!same || p.sel >= p.items.length) p.sel = 0;
    drawPopup();
  }

  function acceptCompletion() {
    const p = S.pop;
    if (!p) return false;
    const item = p.items[p.sel];
    const value = ta.value;
    const caret = ta.selectionEnd;
    const from = caret - p.prefix.length;
    const text = acceptText(item, value[caret] ?? '');
    const next = value.slice(0, from) + text + value.slice(caret);
    edit({ text: next, start: from + text.length, end: from + text.length }, 'other');
    return true;
  }

  const movePopup = (by) => {
    const p = S.pop;
    if (!p) return false;
    p.sel = Math.max(0, Math.min(p.items.length - 1, p.sel + by));
    drawPopup();
    return true;
  };

  // ------------------------------------------------------------------ keys ----

  /** Run an action from script-keys.js. Returns whether the key was handled. */
  function run(action) {
    const v = ta.value;
    const a = ta.selectionStart;
    const b = ta.selectionEnd;
    switch (action) {
      case 'save': onSave(); return true;
      case 'undo': return undo();
      case 'redo': return redo();
      case 'complete': updatePopup({ explicit: true }); return true;
      case 'insertCell': edit(insertCellMarker(v, a)); return true;
      case 'indent': edit(indentEdit(v, a, b, false)); return true;
      case 'dedent': edit(indentEdit(v, a, b, true)); return true;
      case 'newline': edit(newlineEdit(v, a, b)); return true;
      case 'backspace': {
        const e = backspaceEdit(v, a, b);
        if (!e) return false;
        edit(e, 'delete');
        return true;
      }
      case 'popupNext': return movePopup(1);
      case 'popupPrev': return movePopup(-1);
      case 'popupPageNext': return movePopup(8);
      case 'popupPagePrev': return movePopup(-8);
      case 'popupAccept': return acceptCompletion();
      default: return false;
    }
  }

  ta.addEventListener('keydown', (e) => {
    // Plain bubbling listener: nothing here stops any key, Escape least of all.
    if (handleEditorKeydown(e, { popupOpen: () => Boolean(S.pop), run })) return;
    if (NAV_KEYS.has(e.key)) requestAnimationFrame(() => { revealCaret(); if (S.pop) updatePopup({ keepOnlyIfSame: true }); });
  });
  ta.addEventListener('keyup', (e) => {
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'Home' || e.key === 'End') updatePopup({ keepOnlyIfSame: true });
  });
  ta.addEventListener('mouseup', () => { if (S.pop) updatePopup({ keepOnlyIfSame: true }); });
  ta.addEventListener('blur', closePopup);
  ta.addEventListener('scroll', () => { syncScroll(); if (S.pop) placePopup(); });
  window.addEventListener('resize', closePopup);

  // The textarea's own undo and redo (the browser's menu, a shortcut we did not see) go to our history.
  ta.addEventListener('beforeinput', (e) => {
    if (e.inputType === 'historyUndo') { e.preventDefault(); undo(); }
    else if (e.inputType === 'historyRedo') { e.preventDefault(); redo(); }
  });

  ta.addEventListener('input', (e) => {
    afterEdit(kindOf(e.inputType));
    revealCaret();
    // A typed identifier character, a dot or an @ opens the popup; anything else (a space,
    // a bracket, an operator) closes it because the context there offers nothing.
    // (The last character decides: an IME, dictation or a test driver inserts several at once.)
    const typed = e.inputType === 'insertText' && /[A-Za-z0-9_.@]$/.test(e.data || '');
    if (e.inputType === 'insertText' && !typed) closePopup();
    else if (typed || S.pop) updatePopup();
  });

  // --------------------------------------------------------------- the API ----

  /** Remember the file being left, so its history, folds and scroll are there when it is opened again. */
  function stash() {
    if (S.key === null) return;
    S.docs.set(S.key, { stack: S.stack, folded: S.folded, scroll: ta.scrollTop, full: S.full, selStart: ta.selectionStart, selEnd: ta.selectionEnd });
  }

  return {
    root,
    /** The real text. */
    get text() { return S.full; },
    get hasFocus() { return document.activeElement === ta; },
    focus: () => ta.focus(),

    /**
     * Show a file. The same file with different text (changed on disk, reverted)
     * is an edit that can be undone; another file brings back its own history.
     */
    open(key, text, { disabled = false } = {}) {
      ta.disabled = disabled;
      if (key === S.key) {
        if (text !== S.full) this.replaceText(text);
        return;
      }
      closePopup();
      stash();
      S.key = key;
      const doc = S.docs.get(key);
      if (doc && doc.full === text) {
        S.stack = doc.stack;
        S.folded = doc.folded;
        S.full = text;
        S.fv = foldView(S.full, S.folded);
        setTextarea(S.fv.view, Math.min(doc.selStart, S.fv.view.length), Math.min(doc.selEnd, S.fv.view.length));
        measureMetrics();
        render();
        ta.scrollTop = doc.scroll;
      } else {
        S.stack = createUndoStack();
        S.folded = new Set();
        S.full = text;
        S.fv = foldView(text, S.folded);
        setTextarea(S.fv.view, 0, 0);
        S.stack.reset(snapshot());
        measureMetrics();
        render();
        ta.scrollTop = 0;
        ta.scrollLeft = 0;
      }
      syncScroll();
    },

    /** Replace the whole text from outside (revert, a change on disk): undoable, and it does not call onChange. */
    replaceText(text) {
      const row = rowOfOffset(ta.value, ta.selectionEnd);
      S.full = text;
      S.folded = new Set([...S.folded].filter((f) => cellAtLine(parseCells(text).cells, f)?.first === f));
      S.fv = foldView(text, S.folded);
      S.folded = S.fv.folded;
      const at = Math.min(viewRowStart(S.fv.view, row), S.fv.view.length);
      setTextarea(S.fv.view, at, at);
      S.stack.record(snapshot(), 'other', Date.now());
      closePopup();
      render();
    },

    /** Jump to a real line: unfold the cell it is in, select the line, scroll it into view. */
    jumpTo(line) {
      const { cells } = parseCells(S.full);
      const cell = cellAtLine(cells, line);
      if (S.folded.has(cell.first) && line > cell.first) {
        const next = new Set(S.folded);
        next.delete(cell.first);
        setFolds(next);
      }
      const row = lineToViewRow(S.fv.rows, line);
      const start = viewRowStart(ta.value, row);
      const nl = ta.value.indexOf('\n', start);
      closePopup();
      ta.focus();
      ta.setSelectionRange(start, nl < 0 ? ta.value.length : nl);
      ta.scrollTop = scrollForJump({ scrollTop: ta.scrollTop, viewportH: ta.clientHeight, row, lineH: S.lineH, margin: MARGIN_ROWS, contentH: ta.scrollHeight });
      syncScroll();
    },

    /** Diagnostics ({line, severity}) and the running sequence's line (0 for none), drawn on their real lines. */
    setMarks({ diagnostics = S.diags, live = S.live } = {}) {
      S.diags = diagnostics;
      S.live = live;
      drawMarks();
    },

    insertCell: () => { ta.focus(); return run('insertCell'); },
    foldAll,
    /** Cells in the open file, for the toolbar. */
    cellCount: () => (S.fv.hasMarkers ? S.fv.cells.length : 0),
    isCellMarker,
    undo, redo,
    /** Recompute sizes (the pane was hidden or resized). */
    relayout() { measureMetrics(); render(); },
    destroy() { closePopup(); window.removeEventListener('resize', closePopup); },
  };
}
