import test from 'node:test';
import assert from 'node:assert/strict';
import { WebTap, renderTapBytes } from './web-tap.js';

test('bytes render printable, with every other byte escaped', () => {
  assert.equal(renderTapBytes(Buffer.from('HB 1 SUS 450.2')), 'HB 1 SUS 450.2');
  assert.equal(renderTapBytes(Buffer.from([0x41, 0x00, 0x0d, 0x0a, 0x09, 0xff, 0x5c, 0x7f])), 'A\\x00\\r\\n\\t\\xff\\\\\\x7f');
  assert.equal(renderTapBytes(Buffer.alloc(0)), '');
});

test('nothing is kept or sent while off', () => {
  const sent = [];
  const tap = new WebTap({ send: (b) => sent.push(b) });
  tap.write('rx', Buffer.from('x'));
  tap.flush();
  assert.deepEqual(sent, []);
});

test('lines are batched, capped and counted when dropped', () => {
  const sent = [];
  const tap = new WebTap({ send: (b) => sent.push(b), max: 3, intervalMs: 60_000 });
  tap.setEnabled(true);
  for (const s of ['a', 'b', 'c', 'd', 'e']) tap.write(s === 'e' ? 'tx' : 'rx', Buffer.from(s));
  tap.flush();
  tap.setEnabled(false);
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].lines.map((l) => `${l.dir} ${l.text}`), ['rx c', 'rx d', 'tx e']);
  assert.equal(sent[0].dropped, 2);
  tap.flush();
  assert.equal(sent.length, 1, 'an empty flush sends nothing');
});

test('turning it off drops what was pending and stops the timer', () => {
  const sent = [];
  const tap = new WebTap({ send: (b) => sent.push(b), intervalMs: 60_000 });
  tap.setEnabled(true);
  tap.write('rx', Buffer.from('x'));
  tap.setEnabled(false);
  assert.equal(tap.timer, null);
  tap.flush();
  assert.deepEqual(sent, []);
});
