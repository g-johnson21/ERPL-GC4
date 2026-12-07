/**
 * Keeping the caret line visible (script-scroll.js): a new line typed at the
 * bottom must never end up behind the bottom edge.
 *
 *   node --test public/js/script-scroll.test.js
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { scrollForCaret, scrollForJump, visibleRows } from './script-scroll.js';

const base = { viewportH: 200, lineH: 20, margin: 3 };      // 10 rows visible

test('a line comfortably inside the pane does not scroll it', () => {
  assert.equal(scrollForCaret({ ...base, scrollTop: 0, row: 4 }), 0);
  assert.equal(scrollForCaret({ ...base, scrollTop: 100, row: 10 }), 100);
});

test('a caret below the pane scrolls it so the line has the margin under it', () => {
  // Row 9 is the last visible row (bottom at 200); three rows of margin means the bottom edge sits at 260.
  assert.equal(scrollForCaret({ ...base, scrollTop: 0, row: 9 }), 60);
  assert.equal(scrollForCaret({ ...base, scrollTop: 0, row: 30 }), 30 * 20 + 20 + 60 - 200);
});

test('typing line after line at the bottom keeps every new line visible', () => {
  let scrollTop = 0;
  for (let row = 0; row < 200; row++) {
    scrollTop = scrollForCaret({ ...base, scrollTop, row });
    const top = row * 20 - scrollTop;
    assert.ok(top >= 0 && top + 20 <= base.viewportH, `row ${row} on screen (top ${top})`);
    assert.ok(top + 20 + 60 <= base.viewportH || row < 7, `row ${row} has its margin below`);
  }
});

test('a caret above the pane scrolls up, leaving the margin above', () => {
  assert.equal(scrollForCaret({ ...base, scrollTop: 400, row: 10 }), 140);
  assert.equal(scrollForCaret({ ...base, scrollTop: 400, row: 0 }), 0);
  assert.equal(scrollForCaret({ ...base, scrollTop: 400, row: 2 }), 0, 'never past the top');
});

test('never scrolls beyond the end of the content', () => {
  assert.equal(scrollForCaret({ ...base, scrollTop: 0, row: 9, contentH: 220 }), 20);
  assert.equal(scrollForCaret({ ...base, scrollTop: 0, row: 9, contentH: 100 }), 0, 'content shorter than the pane');
});

test('a pane too short for the margin gets what fits', () => {
  const tiny = { viewportH: 60, lineH: 20, margin: 3 };
  const a = scrollForCaret({ ...tiny, scrollTop: 0, row: 5 });
  assert.ok(5 * 20 - a >= 0 && 5 * 20 + 20 - a <= 60);
  assert.equal(scrollForCaret({ ...tiny, scrollTop: a, row: 5 }), a, 'stable: the same caret does not scroll again');
  const one = scrollForCaret({ viewportH: 20, lineH: 20, margin: 3, scrollTop: 0, row: 7 });
  assert.equal(one, 140);
});

test('a jump to a far line puts it a third of the way down; a near one only nudges', () => {
  assert.equal(scrollForJump({ ...base, scrollTop: 0, row: 100 }), 100 * 20 - 66);
  assert.equal(scrollForJump({ ...base, scrollTop: 0, row: 3 }), 0);
  assert.equal(scrollForJump({ ...base, scrollTop: 0, row: 100, contentH: 2100 }), 1900);
  assert.equal(scrollForJump({ ...base, scrollTop: 1000, row: 2 }), 0);
  assert.equal(visibleRows(200, 20), 10);
  assert.equal(visibleRows(5, 20), 1);
});
