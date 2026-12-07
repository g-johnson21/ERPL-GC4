/* script-cells.js — notebook-style cells in a StandScript file, as pure text maths.
 *
 * A line `# %%` (optionally `# %% Title`) starts a cell. It is the marker VS Code
 * and Jupytext use, so the file stays plain Python that every other editor reads:
 * to the checker and the controller it is a comment. Cells are a view of the text
 * and nothing more; nothing here (or in the editor) ever writes a byte the user
 * did not type, so saving writes exactly what is in the buffer, markers included.
 *
 * Collapsing is the one place the editor text and the file text differ: a folded
 * cell's body is taken out of the textarea (a textarea cannot hide lines) and
 * kept aside. foldView() makes the text the textarea shows; applyViewEdit() puts
 * an edit made in that text back into the full file. Hidden text is never lost:
 * if an edit destroys the line a body hangs from, the body comes back.
 *
 * Line numbers here are 1-based and always the real lines of the file.
 */

/** A marker at column 0: `# %%`, `#%%`, `# %% Title`. `# %%%` is not one. */
const CELL_RE = /^#\s*%%(?!%)(.*)$/;

export const isCellMarker = (line) => CELL_RE.test(line);

/** The title after the marker, trimmed ('' when there is none). */
export const cellTitle = (line) => (CELL_RE.exec(line)?.[1] ?? '').trim();

/**
 * The cells of a file. Each is { index, first, last, marker, title }: `first`
 * and `last` are line numbers (inclusive), `marker` says whether `first` is a
 * `# %%` line. Text before the first marker is the first cell (marker: false);
 * a file that starts with a marker has no such cell. `hasMarkers` is false for
 * a plain file, which the editor draws as it always did.
 */
export function parseCells(text) {
  const lines = text.split('\n');
  const starts = [];
  lines.forEach((ln, i) => { if (isCellMarker(ln)) starts.push(i + 1); });
  const cells = [];
  if (starts.length === 0 || starts[0] !== 1) {
    cells.push({ index: 0, first: 1, last: (starts[0] ?? lines.length + 1) - 1, marker: false, title: '' });
  }
  starts.forEach((s, k) => {
    cells.push({ index: cells.length, first: s, last: (starts[k + 1] ?? lines.length + 1) - 1, marker: true, title: cellTitle(lines[s - 1]) });
  });
  return { cells, lines, hasMarkers: starts.length > 0 };
}

/** The cell holding a line number. */
export function cellAtLine(cells, line) {
  return cells.find((c) => line >= c.first && line <= c.last) ?? cells[cells.length - 1];
}

/** The fold keys (first lines) that mean something in this text: a cell of two or more lines. */
export function effectiveFolds(text, folded) {
  const out = new Set();
  if (!folded || !folded.size) return out;
  for (const c of parseCells(text).cells) if (folded.has(c.first) && c.last > c.first) out.add(c.first);
  return out;
}

/**
 * What the textarea shows: the file with each folded cell cut down to its first
 * line. `rows[i]` describes view line i: `no` is the real line number, `cell`
 * the cell index, `hidden` how many lines are folded away after it.
 */
export function foldView(text, folded) {
  const { cells, lines, hasMarkers } = parseCells(text);
  const keys = effectiveFolds(text, folded);
  const out = [];
  const rows = [];
  for (const c of cells) {
    const hide = keys.has(c.first);
    for (let n = c.first; n <= (hide ? c.first : c.last); n++) {
      out.push(lines[n - 1]);
      rows.push({ no: n, cell: c.index, hidden: hide && n === c.first ? c.last - c.first : 0 });
    }
  }
  return { view: out.join('\n'), rows, cells, hasMarkers, folded: keys };
}

/**
 * The textarea now holds `newView`; what is the file, and what is folded?
 * The edit is found as the lines that changed between the view the user had and
 * the one they have; a folded body hangs from its first line, wherever that
 * line went. If that line was rewritten in place the body stays with it; if the
 * lines around it were replaced by a different number of lines, it moves to the
 * nearest line of the replacement; if every line of the span was deleted, it
 * stays with the line before. So an edit can move hidden text but never drop it.
 */
export function applyViewEdit(oldFull, folded, newView) {
  const old = foldView(oldFull, folded);
  const oldLines = old.view.split('\n');
  const newLines = newView.split('\n');
  if (!old.folded.size) return { full: newView, folded: new Set() };
  const fullLines = oldFull.split('\n');

  let p = 0;
  while (p < oldLines.length && p < newLines.length && oldLines[p] === newLines[p]) p++;
  let s = 0;
  while (s < oldLines.length - p && s < newLines.length - p
    && oldLines[oldLines.length - 1 - s] === newLines[newLines.length - 1 - s]) s++;
  const delta = newLines.length - oldLines.length;
  const oldSpan = oldLines.length - s - p;
  const newSpan = newLines.length - s - p;

  const hang = new Map();               // new view line -> [bodies]
  old.rows.forEach((row, i) => {
    if (!row.hidden) return;
    const body = fullLines.slice(row.no, row.no + row.hidden);
    let j;
    if (i < p) j = i;
    else if (i >= oldLines.length - s) j = i + delta;
    else if (oldSpan === newSpan) j = i;
    else if (newSpan === 0) j = Math.max(0, p - 1);
    else j = Math.min(i, p + newSpan - 1);
    if (!hang.has(j)) hang.set(j, []);
    hang.get(j).push(body);
  });

  const out = [];
  const keys = [];
  newLines.forEach((line, j) => {
    out.push(line);
    const bodies = hang.get(j);
    if (!bodies) return;
    keys.push(out.length);
    for (const b of bodies) out.push(...b);
  });
  const full = out.join('\n');
  const valid = new Set(parseCells(full).cells.filter((c) => c.last > c.first).map((c) => c.first));
  return { full, folded: new Set(keys.filter((k) => valid.has(k))) };
}

/**
 * Which view row shows a real line. A line folded away is shown by the row of
 * the cell's first line, so a diagnostic or the running-line bar inside a
 * folded cell still has somewhere to be.
 */
export function lineToViewRow(rows, line) {
  let found = 0;
  for (let i = 0; i < rows.length; i++) {
    if (rows[i].no <= line) found = i; else break;
  }
  return found;
}

/** Character offset in `view` of the start of view row `row` (0-based). */
export function viewRowStart(view, row) {
  let pos = 0;
  for (let n = 0; n < row; n++) {
    const nl = view.indexOf('\n', pos);
    if (nl < 0) return view.length;
    pos = nl + 1;
  }
  return pos;
}

/** 0-based view row of a character offset. */
export function rowOfOffset(view, offset) {
  let row = 0;
  for (let i = view.indexOf('\n'); i >= 0 && i < offset; i = view.indexOf('\n', i + 1)) row++;
  return row;
}

/** Title shown on a cell's header: its title, or a stand-in so an untitled cell still reads as one. */
export const cellLabel = (cell, ordinal) => cell.title || (cell.marker ? `Cell ${ordinal}` : 'Top of file');

/**
 * The text edit for "new cell here". On a blank line the marker takes the line;
 * on a line with code it goes on a fresh line after it (with a blank line before
 * it, as Jupytext writes them), so what follows the caret's line is the new
 * cell's. The placeholder title is selected, so typing names the cell.
 */
export function insertCellMarker(text, caret) {
  const lineBegin = text.lastIndexOf('\n', caret - 1) + 1;
  const nl = text.indexOf('\n', caret);
  const lineEnd = nl < 0 ? text.length : nl;
  const title = 'New cell';
  const marker = `# %% ${title}`;
  const blank = text.slice(lineBegin, lineEnd).trim() === '';
  if (blank) {
    const next = text.slice(0, lineBegin) + marker + text.slice(lineEnd);
    return { text: next, start: lineBegin + 5, end: lineBegin + 5 + title.length };
  }
  const ins = `\n\n${marker}`;
  const next = text.slice(0, lineEnd) + ins + text.slice(lineEnd);
  const at = lineEnd + 2 + 5;
  return { text: next, start: at, end: at + title.length };
}

/** Length of view row `row` (0-based), without its newline. */
function rowLength(view, row) {
  const start = viewRowStart(view, row);
  const nl = view.indexOf('\n', start);
  return (nl < 0 ? view.length : nl) - start;
}

/**
 * Where a caret goes when the view changes under it (a cell folded or unfolded,
 * an undo): the same real line and column in the new view. A caret that was in
 * text now folded away lands at the end of the cell's first line.
 */
export function remapOffset(oldView, oldRows, newView, newRows, offset) {
  const row = Math.min(rowOfOffset(oldView, offset), oldRows.length - 1);
  const col = offset - viewRowStart(oldView, row);
  const no = oldRows[row].no;
  const nr = lineToViewRow(newRows, no);
  const len = rowLength(newView, nr);
  const folded = newRows[nr].no !== no;
  return viewRowStart(newView, nr) + (folded ? len : Math.min(col, len));
}

/** A caret offset in the folded view as an offset in the real file text. */
export function viewToFullOffset(full, rows, view, offset) {
  const row = Math.min(rowOfOffset(view, offset), rows.length - 1);
  const col = offset - viewRowStart(view, row);
  return lineStart(full, rows[row].no) + col;
}

function lineStart(text, line) {
  let pos = 0;
  for (let n = 1; n < line; n++) {
    const nl = text.indexOf('\n', pos);
    if (nl < 0) return text.length;
    pos = nl + 1;
  }
  return pos;
}
