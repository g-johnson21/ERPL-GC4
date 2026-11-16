/**
 * The pure parts of StandScript on the screen (scripts-model.js): which
 * sequences get a button, hold points and their tokens, diagnostics by file,
 * sync wording, parameter limits, and the editor's Tab and Enter.
 *
 *   node --test public/js/scripts-model.test.js
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mergeSequences, visibleSequences, sequenceSignature, holdPoint, sequenceStatusLine, diagnosticsByFile, fileStatuses, countDiagnostics,
  describeSync, paramProblem, ruleRows, ruleLabel, ruleState, fmtScriptValue, gutterText, lineStart, indentEdit, enterIndent,
  highlightLine, validScriptName, formatDiagnostic,
} from './scripts-model.js';

test('config autosequences and script sequences merge; hidden ones get no button; a config id is never shadowed', () => {
  const merged = mergeSequences(
    [{ id: 'seq-a', name: 'A' }, { id: 'seq-h', name: 'H', hidden: true }],
    [{ id: 'copv', name: 'COPV' }, { id: 'seq-a', name: 'shadow' }, { id: 'quiet', name: 'Q', hidden: true }]);
  assert.deepEqual(merged.map((s) => [s.id, s.source]), [['seq-a', 'timeline'], ['seq-h', 'timeline'], ['copv', 'script'], ['quiet', 'script']]);
  assert.deepEqual(visibleSequences(merged).map((s) => s.id), ['seq-a', 'copv']);
  const sig = sequenceSignature(visibleSequences(merged));
  assert.notEqual(sig, sequenceSignature(visibleSequences(mergeSequences([], []))));
  assert.equal(sig, sequenceSignature(visibleSequences(merged)), 'stable');
  assert.deepEqual(mergeSequences(undefined, undefined), []);
});

test('a hold point has a token and a button; a gate and an idle sequence do not', () => {
  assert.deepEqual(holdPoint({ running: true, hold: { kind: 'point', token: 'h3', label: 'Go?', waited: 2 } }), { token: 'h3', label: 'Go?', waited: 2 });
  assert.equal(holdPoint({ running: true, hold: { kind: 'gate', label: 'PT>5', waited: 1 } }), null);
  assert.equal(holdPoint({ running: true, hold: { kind: 'point', label: 'no token' } }), null);
  assert.equal(holdPoint({ running: false, hold: { kind: 'point', token: 'h1' } }), null);
  assert.equal(holdPoint(null), null);
});

test('the status line says what the sequence waits for', () => {
  assert.equal(sequenceStatusLine({ running: false }), '');
  assert.equal(sequenceStatusLine({ running: true, hold: { kind: 'point', label: 'Proceed?' } }), 'HOLD · Proceed?');
  assert.equal(sequenceStatusLine({ running: true, hold: { kind: 'gate', label: 'PT5 > 250', waited: 1.234, timeout: 3 } }), 'HOLD · PT5 > 250 · 1.2 / 3 s');
  assert.equal(sequenceStatusLine({ running: true, source: 'script', waiting: 'wait 2 s', line: 14 }), 'wait 2 s · line 14');
  assert.equal(sequenceStatusLine({ running: true, source: 'timeline', waiting: 'at T+2.00' }), '');
});

test('diagnostics group by file, sort by line, and give each file a status dot', () => {
  const d = [
    { file: 'a.py', line: 9, col: 1, message: 'late', severity: 'error' },
    { file: 'a.py', line: 2, col: 4, message: 'early', severity: 'error' },
    { file: 'b.py', line: 1, col: 1, message: 'meh', severity: 'warning' },
    { file: 'stand.json', line: 0, col: 0, message: 'config', severity: 'warning' },
  ];
  assert.deepEqual(diagnosticsByFile(d)['a.py'].map((x) => x.line), [2, 9]);
  assert.deepEqual(fileStatuses(['a.py', 'b.py', 'c.py'], d), { 'a.py': 'error', 'b.py': 'warning', 'c.py': 'ok' });
  assert.deepEqual(countDiagnostics(d), { errors: 2, warnings: 2 });
  assert.equal(formatDiagnostic(d[1]), 'a.py:2:4: error: early');
  assert.equal(formatDiagnostic(d[3]), 'stand.json: warning: config');
});

test('sync wording: in sync, differs with the reason, refused', () => {
  assert.equal(describeSync([]).kind, 'idle');
  assert.equal(describeSync([{ node: 'gse', state: 'in-sync' }]).kind, 'ok');
  const w = describeSync([{ node: 'gse', state: 'differs', reason: 'the controller is ARMED' }]);
  assert.equal(w.kind, 'warn');
  assert.match(w.text, /ARMED/);
  const e = describeSync([{ node: 'gse', state: 'differs', refused: true, reason: 'scripts did not check' }]);
  assert.equal(e.kind, 'error');
  assert.match(e.text, /Refused by gse: scripts did not check/);
});

test('a parameter is checked against its limits before it is sent', () => {
  const def = { min: 1, max: 15 };
  assert.equal(paramProblem(def, '8'), null);
  assert.equal(paramProblem(def, 8), null);
  assert.match(paramProblem(def, '0.5'), /at least 1/);
  assert.match(paramProblem(def, '16'), /at most 15/);
  assert.match(paramProblem(def, ''), /number/);
  assert.match(paramProblem(def, 'abc'), /number/);
  assert.equal(paramProblem({}, '-5'), null, 'no limits, no complaint');
  assert.equal(paramProblem(undefined, '3'), null);
});

test('rules sort rules first then trips; each kind says what its truth means', () => {
  const rows = ruleRows({
    'trip:f.py:9': { kind: 'trip', true: false, file: 'f.py', line: 9 },
    zeta: { kind: 'rule', enabled: true, true: true, file: 'f.py', line: 30 },
    alpha: { kind: 'when', enabled: true, true: false, file: 'f.py', line: 20 },
  });
  assert.deepEqual(rows.map((r) => r.name), ['alpha', 'zeta', 'trip:f.py:9']);
  assert.equal(ruleLabel(rows[2]), 'f.py:9');
  assert.deepEqual(ruleState(rows[0]), { text: 'waiting', kind: 'idle' });
  assert.deepEqual(ruleState(rows[1]), { text: 'acting', kind: 'warn' });
  assert.equal(ruleState({ kind: 'trip', true: true }).text, 'TRUE');
  assert.equal(ruleState({ kind: 'rule', enabled: false }).text, 'off');
  assert.equal(ruleState({ kind: 'rule', fault: 'boom', enabled: false }).kind, 'error');
});

test('values print as an operator reads them', () => {
  assert.equal(fmtScriptValue(null), 'n/a');
  assert.equal(fmtScriptValue(true), 'True');
  assert.equal(fmtScriptValue(5), '5');
  assert.equal(fmtScriptValue(1.23456789), '1.2346');
});

test('script file names', () => {
  assert.equal(validScriptName('hot_fire.py'), true);
  assert.equal(validScriptName('../x.py'), false);
  assert.equal(validScriptName('standscript.pyi'), false);
});

test('the gutter and line offsets', () => {
  assert.equal(gutterText(''), '1');
  assert.equal(gutterText('a\nb\nc'), '1\n2\n3');
  assert.equal(lineStart('ab\ncd\nef', 1), 0);
  assert.equal(lineStart('ab\ncd\nef', 2), 3);
  assert.equal(lineStart('ab\ncd\nef', 3), 6);
  assert.equal(lineStart('ab', 9), 2);
});

test('Tab inserts up to the next four-column stop; Shift+Tab takes one level off; a selection indents every line it touches', () => {
  assert.deepEqual(indentEdit('x = 1', 0, 0, false), { text: '    x = 1', start: 4, end: 4 });
  assert.deepEqual(indentEdit('ab', 2, 2, false), { text: 'ab  ', start: 4, end: 4 });
  assert.equal(indentEdit('    x', 5, 5, true).text, 'x');
  assert.equal(indentEdit('  x', 3, 3, true).text, 'x', 'less than a full level');
  const two = indentEdit('a\nb\nc', 0, 3, false);
  assert.equal(two.text, '    a\n    b\nc');
  assert.deepEqual([two.start, two.end], [4, 11]);
  const back = indentEdit(two.text, two.start, two.end, true);
  assert.equal(back.text, 'a\nb\nc');
  // a selection ending at the very start of a line does not touch that line
  assert.equal(indentEdit('a\nb', 0, 2, false).text, '    a\nb');
  assert.equal(indentEdit('abc', 0, 2, false).text, '    c', 'one partial line: the selection becomes an indent');
});

test('Enter keeps the indent and adds a level after a colon', () => {
  assert.equal(enterIndent('    x = 1', 9), '    ');
  assert.equal(enterIndent('def f():', 8), '    ');
  assert.equal(enterIndent('    if a:  ', 11), '        ');
  assert.equal(enterIndent('x', 1), '');
});

test('highlighting is comments, strings, numbers, keywords and decorators, and never drops a character', () => {
  const line = '@sequence(label="a #b")  # note 3';
  const segs = highlightLine(line);
  assert.equal(segs.map((s) => s.text).join(''), line);
  assert.deepEqual(segs.find((s) => s.text === '@sequence').cls, 'd');
  assert.equal(segs.find((s) => s.text === '"a #b"').cls, 's', 'a # inside a string is not a comment');
  assert.equal(segs.at(-1).cls, 'c');
  const k = highlightLine('if x > 10.5 and not y:');
  assert.equal(k.map((s) => s.text).join(''), 'if x > 10.5 and not y:');
  assert.deepEqual(k.filter((s) => s.cls === 'k').map((s) => s.text), ['if', 'and', 'not']);
  assert.equal(k.find((s) => s.text === '10.5').cls, 'n');
  assert.deepEqual(highlightLine(''), []);
  assert.equal(highlightLine('f"{x:.1f} unterminated').map((s) => s.text).join(''), 'f"{x:.1f} unterminated');
});
