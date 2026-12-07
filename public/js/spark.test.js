import { test } from 'node:test';
import assert from 'node:assert/strict';
import { niceTicks, timeStep, fmtAgo } from './spark.js';

test('niceTicks picks round values, at most max of them, inside the range', () => {
  assert.deepEqual(niceTicks(12.3, 17.9, 3), { step: 2, ticks: [14, 16] });
  assert.deepEqual(niceTicks(0, 1000, 3).ticks, [0, 500, 1000]);
  assert.deepEqual(niceTicks(-0.37, 0.42, 3).ticks, [-0.25, 0, 0.25]);
  assert.deepEqual(niceTicks(0.1, 0.4, 4).ticks, [0.1, 0.2, 0.3, 0.4]);
  for (const [lo, hi, max] of [[5990, 6010, 3], [71.2, 72.9, 4], [-3, 1e5, 2]]) {
    const { ticks } = niceTicks(lo, hi, max);
    assert.ok(ticks.length >= 1 && ticks.length <= max, `${lo}..${hi}: ${ticks}`);
    assert.ok(ticks.every((v) => v >= lo && v <= hi));
  }
  assert.deepEqual(niceTicks(5, 5, 3).ticks, []);
});

test('time gridlines divide every window into at most five round steps', () => {
  assert.deepEqual([10, 30, 60, 120, 300].map(timeStep), [2, 10, 15, 30, 60]);
  assert.deepEqual([0, 20, 90, 120].map(fmtAgo), ['now', '−20s', '−90s', '−2m']);
});
