/**
 * Notebook cells in a script (script-cells.js): parsing `# %%` markers, folding a
 * cell out of the textarea and putting edits back, and mapping real line numbers
 * to the rows the editor shows.
 *
 *   node --test public/js/script-cells.test.js
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isCellMarker, cellTitle, parseCells, cellAtLine, effectiveFolds, foldView, applyViewEdit, lineToViewRow,
  viewRowStart, rowOfOffset, insertCellMarker, cellLabel,
} from './script-cells.js';

const FILE = ['"""doc"""', 'import_line', '', '# %% Constants', 'A = 1', 'B = 2', '', '# %%', 'x = 3', '', '# %% Units', 'def f():', '    pass', ''].join('\n');

test('what is a marker: `# %%` at column 0, with or without a title', () => {
  for (const ok of ['# %%', '#%%', '# %% Title', '#   %%   spaced', '# %% [markdown]']) assert.equal(isCellMarker(ok), true, ok);
  for (const no of ['# %%%', '    # %% indented', '#%', '# % %', 'x = 1  # %%', '## %%', '']) assert.equal(isCellMarker(no), false, no);
  assert.equal(cellTitle('# %%  Press the tank  '), 'Press the tank');
  assert.equal(cellTitle('# %%'), '');
});

test('cells: text before the first marker is the first cell', () => {
  const { cells, hasMarkers } = parseCells(FILE);
  assert.equal(hasMarkers, true);
  assert.deepEqual(cells.map((c) => [c.first, c.last, c.marker, c.title]), [
    [1, 3, false, ''], [4, 7, true, 'Constants'], [8, 10, true, ''], [11, 14, true, 'Units'],
  ]);
  assert.equal(cellAtLine(cells, 5).title, 'Constants');
  assert.equal(cellAtLine(cells, 14).title, 'Units');
  assert.equal(cellAtLine(cells, 99).title, 'Units');
});

test('a file that starts with a marker has no top cell; a plain file is one cell with no markers', () => {
  const { cells } = parseCells('# %% First\nx = 1\n# %% Second\ny = 2');
  assert.deepEqual(cells.map((c) => [c.first, c.last, c.marker]), [[1, 2, true], [3, 4, true]]);
  const plain = parseCells('a\nb\n');
  assert.equal(plain.hasMarkers, false);
  assert.deepEqual(plain.cells.map((c) => [c.first, c.last, c.marker]), [[1, 3, false]]);
  assert.deepEqual(parseCells('').cells.map((c) => [c.first, c.last]), [[1, 1]]);
  assert.equal(cellLabel({ marker: true, title: '' }, 3), 'Cell 3');
  assert.equal(cellLabel({ marker: false, title: '' }, 1), 'Top of file');
  assert.equal(cellLabel({ marker: true, title: 'Hi' }, 2), 'Hi');
});

test('folding hides a cell body, keeps its first line, and keeps real line numbers', () => {
  const v = foldView(FILE, new Set([4]));
  assert.deepEqual(v.view.split('\n'), ['"""doc"""', 'import_line', '', '# %% Constants', '# %%', 'x = 3', '', '# %% Units', 'def f():', '    pass', '']);
  assert.deepEqual(v.rows.map((r) => r.no), [1, 2, 3, 4, 8, 9, 10, 11, 12, 13, 14]);
  assert.equal(v.rows[3].hidden, 3);
  assert.deepEqual([...v.folded], [4]);
  // Nothing folded: the view is the file, byte for byte.
  assert.equal(foldView(FILE, new Set()).view, FILE);
  // A key that is not a cell start, or a one-line cell, folds nothing.
  assert.equal(foldView(FILE, new Set([5, 99])).view, FILE);
  assert.deepEqual([...effectiveFolds('# %% a\n# %% b\nx', new Set([1, 2]))], [2]);
});

test('every row maps back to a real line, and a hidden line shows on its cell header', () => {
  const v = foldView(FILE, new Set([4, 11]));
  assert.equal(lineToViewRow(v.rows, 4), 3);
  assert.equal(lineToViewRow(v.rows, 6), 3, 'a line inside the folded cell is shown by its header row');
  assert.equal(lineToViewRow(v.rows, 8), 4);
  assert.equal(lineToViewRow(v.rows, 13), v.rows.findIndex((r) => r.no === 11));
  assert.equal(lineToViewRow(v.rows, 1), 0);
  assert.equal(viewRowStart('ab\ncd\nef', 2), 6);
  assert.equal(viewRowStart('ab', 5), 2);
  assert.equal(rowOfOffset('ab\ncd\nef', 4), 1);
  assert.equal(rowOfOffset('ab\ncd\nef', 8), 2);
});

/** Replace `view[from, to)` as a user edit and put it back through applyViewEdit. */
function edit(full, folded, from, to, text) {
  const { view } = foldView(full, folded);
  return applyViewEdit(full, folded, view.slice(0, from) + text + view.slice(to));
}

test('editing the visible text of a folded file changes the file and leaves the hidden body alone', () => {
  const folded = new Set([4]);
  const { view } = foldView(FILE, folded);
  // Typing in a visible line.
  let r = edit(FILE, folded, view.indexOf('x = 3') + 5, view.indexOf('x = 3') + 5, '0');
  assert.equal(r.full, FILE.replace('x = 3', 'x = 30'));
  assert.deepEqual([...r.folded], [4]);
  // Adding lines above the fold moves its key.
  r = edit(FILE, folded, view.indexOf('import_line'), view.indexOf('import_line'), 'extra\nlines\n');
  assert.equal(r.full, FILE.replace('import_line', 'extra\nlines\nimport_line'));
  assert.deepEqual([...r.folded], [6]);
  // Deleting a line above.
  r = edit(FILE, folded, view.indexOf('import_line'), view.indexOf('import_line') + 'import_line\n'.length, '');
  assert.equal(r.full, FILE.replace('import_line\n', ''));
  assert.deepEqual([...r.folded], [3]);
  // Retitling the folded cell's header in place keeps the body with it.
  r = edit(FILE, folded, view.indexOf('Constants'), view.indexOf('Constants') + 9, 'Limits');
  assert.equal(r.full, FILE.replace('Constants', 'Limits'));
  assert.deepEqual([...r.folded], [4]);
  // Enter at the end of the header lands after the body: still inside the cell.
  const endOfHeader = view.indexOf('# %% Constants') + '# %% Constants'.length;
  r = edit(FILE, folded, endOfHeader, endOfHeader, '\n');
  assert.equal(r.full, FILE.replace('# %% Constants\nA = 1\nB = 2\n', '# %% Constants\nA = 1\nB = 2\n\n'));
  assert.deepEqual([...r.folded], [4]);
});

test('hidden text is never lost, however the edit lands on the header', () => {
  const folded = new Set([4]);
  const { view } = foldView(FILE, folded);
  const h = view.indexOf('# %% Constants');
  // The header line is deleted outright: the body comes back where it was.
  let r = edit(FILE, folded, h, h + '# %% Constants\n'.length, '');
  assert.ok(r.full.includes('A = 1\nB = 2'), 'the body survives');
  assert.equal(r.full, FILE.replace('# %% Constants\n', ''));
  assert.equal(r.folded.size, 0);
  // The marker text is destroyed in place: the body stays, and the fold lapses.
  r = edit(FILE, folded, h, h + 5, 'zz');
  assert.ok(r.full.includes('A = 1\nB = 2'));
  assert.equal(r.folded.size, 0);
  // A selection from above the fold to below it is replaced: the hidden lines are kept.
  r = edit(FILE, folded, view.indexOf('import_line'), view.indexOf('x = 3'), 'REPLACED\n');
  assert.ok(r.full.includes('A = 1\nB = 2'), 'hidden lines outlive a selection delete across them');
  // Paste a different number of lines over the header.
  r = edit(FILE, folded, h, h + '# %% Constants'.length, 'one\ntwo\nthree');
  assert.ok(r.full.includes('A = 1\nB = 2'));
  // The whole view replaced.
  r = applyViewEdit(FILE, folded, 'wholly new');
  assert.ok(r.full.includes('A = 1\nB = 2'));
});

test('two folds at once, and an edit between them', () => {
  const folded = new Set([4, 11]);
  const { view } = foldView(FILE, folded);
  const at = view.indexOf('x = 3');
  const r = edit(FILE, folded, at, at + 5, 'x = 99\ny = 100');
  assert.equal(r.full, FILE.replace('x = 3', 'x = 99\ny = 100'));
  assert.deepEqual([...r.folded].sort((a, b) => a - b), [4, 12]);
  assert.ok(foldView(r.full, r.folded).view.includes('y = 100'));
  assert.ok(!foldView(r.full, r.folded).view.includes('def f()'));
});

test('with nothing folded an edit is just the new text', () => {
  const r = applyViewEdit('a\nb', new Set(), 'a\nbb\nc');
  assert.deepEqual([r.full, [...r.folded]], ['a\nbb\nc', []]);
});

test('a trailing newline survives a fold of the last cell', () => {
  const text = 'a\n# %% last\nb\nc\n';
  const v = foldView(text, new Set([2]));
  assert.equal(v.view, 'a\n# %% last');
  assert.equal(applyViewEdit(text, new Set([2]), 'a\n# %% last').full, text);
});

test('insert cell: on a blank line the marker takes it; elsewhere it goes after the line', () => {
  let r = insertCellMarker('a = 1\n\nb = 2', 6);
  assert.equal(r.text, 'a = 1\n# %% New cell\nb = 2');
  assert.equal(r.text.slice(r.start, r.end), 'New cell');
  r = insertCellMarker('a = 1\nb = 2', 2);
  assert.equal(r.text, 'a = 1\n\n# %% New cell\nb = 2');
  assert.equal(r.text.slice(r.start, r.end), 'New cell');
  r = insertCellMarker('x = 1', 5);
  assert.equal(r.text, 'x = 1\n\n# %% New cell');
  r = insertCellMarker('', 0);
  assert.equal(r.text, '# %% New cell');
  // The new marker really does start a cell.
  assert.equal(parseCells(insertCellMarker('a\nb', 1).text).cells.length, 2);
});

import { remapOffset, viewToFullOffset } from './script-cells.js';

test('a caret keeps its real line and column across a fold, and lands on the header when its text is folded away', () => {
  const open = foldView(FILE, new Set());
  const shut = foldView(FILE, new Set([4]));
  const at = (view, needle, extra = 0) => view.indexOf(needle) + extra;
  // After the fold: line 9 `x = 3`, column 2.
  const was = at(open.view, 'x = 3', 2);
  const now = remapOffset(open.view, open.rows, shut.view, shut.rows, was);
  assert.equal(now, at(shut.view, 'x = 3', 2));
  // Inside the folded cell: the end of its first line.
  const inside = at(open.view, 'B = 2', 3);
  assert.equal(remapOffset(open.view, open.rows, shut.view, shut.rows, inside), at(shut.view, '# %% Constants') + '# %% Constants'.length);
  // And back out again.
  assert.equal(remapOffset(shut.view, shut.rows, open.view, open.rows, at(shut.view, 'x = 3', 2)), was);
  // A column past the end of a shorter line is clamped.
  assert.equal(remapOffset('abcdef\nx', [{ no: 1 }, { no: 2 }], 'ab\nx', [{ no: 1 }, { no: 2 }], 5), 2);
});

test('a view offset is an offset in the real file', () => {
  const v = foldView(FILE, new Set([4]));
  const off = v.view.indexOf('x = 3') + 4;
  assert.equal(viewToFullOffset(FILE, v.rows, v.view, off), FILE.indexOf('x = 3') + 4);
  assert.equal(viewToFullOffset(FILE, v.rows, v.view, 0), 0);
});
