import test from 'node:test';
import assert from 'node:assert/strict';
import { opLogName, opState, nextOpName, currentAfterDelete, splitGroups } from './overview-model.js';

test('an OP name becomes a log name the recorder keeps as is', () => {
  assert.equal(opLogName('OP10'), 'op10');
  assert.equal(opLogName('OP 20 / LOX fill!'), 'op20loxfill');
  assert.equal(opLogName('Op-3_b'), 'op-3_b');
  assert.equal(opLogName('***'), 'op', 'never empty');
});

test('OPs before the current one are complete, after it pending', () => {
  assert.deepEqual([0, 1, 2, 3].map((i) => opState(i, 2)), ['complete', 'complete', 'active', 'pending']);
  assert.deepEqual([0, 1].map((i) => opState(i, -1)), ['pending', 'pending'], 'none started');
});

test('+ suggests the next multiple of ten', () => {
  assert.equal(nextOpName(['OP10', 'OP20', 'OP30']), 'OP40');
  assert.equal(nextOpName(['OP10', 'OP25']), 'OP30');
  assert.equal(nextOpName(['Leak check', 'op 40']), 'OP50');
  assert.equal(nextOpName([]), 'OP10');
});

test('deleting an OP keeps the in-progress marker on its row', () => {
  assert.equal(currentAfterDelete(2, 0), 1, 'a row above moved it up');
  assert.equal(currentAfterDelete(2, 3), 2, 'a row below changes nothing');
  assert.equal(currentAfterDelete(2, 2), 1, 'deleting it falls back one');
  assert.equal(currentAfterDelete(0, 0), -1);
  assert.equal(currentAfterDelete(-1, 0), -1);
});

test('sensor groups split into two even runs at a group boundary', () => {
  const g = (id, n) => ({ id, sensors: Array.from({ length: n }, (_, i) => `${id}${i}`) });
  const draco = [g('lox', 7), g('fuel', 7), g('misc', 3), g('thrust', 4), g('temp', 8)];
  const [a, b] = splitGroups(draco);
  assert.deepEqual(a.map((x) => x.id), ['lox', 'fuel']);
  assert.deepEqual(b.map((x) => x.id), ['misc', 'thrust', 'temp']);
  assert.deepEqual(splitGroups([g('only', 5)]).map((x) => x.length), [1, 0]);
  assert.deepEqual(splitGroups([]).map((x) => x.length), [0, 0]);
});
