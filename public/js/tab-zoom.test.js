import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nextZoom } from './tab-zoom.js';

test('nextZoom steps, clamps at the ends, and resets', () => {
  assert.equal(nextZoom(1, 1), 1.1);
  assert.equal(nextZoom(1, -1), 0.9);
  assert.equal(nextZoom(2, 1), 2);
  assert.equal(nextZoom(0.5, -1), 0.5);
  assert.equal(nextZoom(1.5, 0), 1);
});
