/**
 * The script editor's undo history (script-undo.js).
 *
 *   node --test public/js/script-undo.test.js
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createUndoStack } from './script-undo.js';

const S = (text) => ({ text });

test('undo and redo walk the states; a new edit drops the redo tail', () => {
  const u = createUndoStack();
  u.reset(S('a'));
  assert.equal(u.canUndo, false);
  assert.equal(u.undo(), null);
  u.record(S('ab'), 'other', 0);
  u.record(S('abc'), 'other', 1);
  assert.equal(u.undo().text, 'ab');
  assert.equal(u.undo().text, 'a');
  assert.equal(u.undo(), null);
  assert.equal(u.redo().text, 'ab');
  u.record(S('abX'), 'other', 2);
  assert.equal(u.redo(), null, 'a new edit forgets what was undone');
  assert.equal(u.undo().text, 'ab');
});

test('typing in a burst is one undo step; a pause, a different kind, or a line break is another', () => {
  const u = createUndoStack({ groupMs: 1000 });
  u.reset(S(''));
  u.record(S('h'), 'type', 0);
  u.record(S('he'), 'type', 100);
  u.record(S('hel'), 'type', 200);
  u.record(S('hel '), 'type', 5000);        // after a pause
  u.record(S('hel x'), 'type', 5100);
  u.record(S('hel x\n'), 'other', 5200);    // a line break stands alone
  u.record(S('hel x\ny'), 'type', 5300);
  assert.equal(u.undo().text, 'hel x\n');
  assert.equal(u.undo().text, 'hel x', 'the burst after the pause');
  assert.equal(u.undo().text, 'hel', 'the first burst');
  assert.equal(u.undo().text, '');
  assert.equal(u.undo(), null);
});

test('typing then deleting are separate steps, and undoing breaks the group', () => {
  const u = createUndoStack();
  u.reset(S('ab'));
  u.record(S('abc'), 'type', 0);
  u.record(S('ab'), 'delete', 10);
  assert.equal(u.undo().text, 'abc');
  u.record(S('abd'), 'type', 20);           // right after an undo: not merged into the old group
  assert.equal(u.undo().text, 'abc');
});

test('the baseline is never overwritten by grouping, and the history is capped', () => {
  const u = createUndoStack({ limit: 3 });
  u.reset(S('0'));
  u.record(S('1'), 'type', 0);
  assert.equal(u.undo().text, '0');
  const c = createUndoStack({ limit: 3 });
  c.reset(S('0'));
  for (let i = 1; i <= 6; i++) c.record(S(String(i)), 'other', i);
  const seen = [];
  for (let s = c.undo(); s; s = c.undo()) seen.push(s.text);
  assert.deepEqual(seen, ['5', '4'], 'the oldest states fall off, the newest stay');
});

test('reset forgets everything (a different file was opened)', () => {
  const u = createUndoStack();
  u.reset(S('a'));
  u.record(S('b'), 'other', 0);
  u.reset(S('z'));
  assert.equal(u.canUndo, false);
  assert.equal(u.canRedo, false);
  assert.equal(u.current.text, 'z');
});
