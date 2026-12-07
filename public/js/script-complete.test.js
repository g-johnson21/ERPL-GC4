/**
 * What the script editor offers as you type (script-complete.js): built-ins by
 * the unit they are allowed in, the stand's tags with their real ids, the
 * script's own names (from the controller's summary and from the text being
 * typed), attributes after a dot, keyword arguments, and nothing inside
 * comments and strings.
 *
 *   node --test public/js/script-complete.test.js
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildCatalog, completionsAt, parseDefinitions, unitAt, localsAt, scanContext, scriptName, FUNCTIONS } from './script-complete.js';

const config = {
  valves: [{ id: 'SV-LOXV', name: 'LOX vent' }, { id: 'MV-LOX', name: 'LOX main' }],
  sensors: [{ id: 'PT4', name: 'LOX tank', units: 'psi' }, { id: 'TC1', units: 'degC' }],
  bangbang: [{ id: 'bb-ox', name: 'LOX tank press' }],
  goxPurge: { id: 'goxPurge' },
  autosequences: [{ id: 'seq-hotfire', name: 'HOT FIRE' }],
};
const summary = {
  names: { SV_LOXV: 'SV-LOXV', MV_LOX: 'MV-LOX', PT4: 'PT4', TC1: 'TC1', bb_ox: 'bb-ox', goxPurge: 'goxPurge', seq_hotfire: 'seq-hotfire' },
  sequences: [{ id: 'purge_both', label: 'Purge both', file: 'example.py', line: 64 }],
  params: [{ name: 'purge_time', default: 5, min: 1, max: 30, units: 's', file: 'example.py', line: 18 }],
  vars: [{ name: 'count', initial: 0 }],
  consts: { TANK_TRIP_PSI: 1150 },
  rules: [{ name: 'lox_tank_relief', kind: 'rule' }],
};
const catalog = buildCatalog({ config, summary, names: summary.names });
const ctx = { catalog };

/** Complete at the `|` in a snippet. */
function at(snippet, opts) {
  const caret = snippet.indexOf('|');
  return completionsAt(snippet.replace('|', ''), caret, ctx, opts);
}
const labels = (r) => (r ? r.items.map((i) => i.label) : []);

const SEQ = '@sequence(label="x")\ndef s():\n    ';
const RULE = '@rule\ndef r():\n    ';

test('a tag is offered with what it is and its real id', () => {
  const r = at(`${SEQ}op|`);
  assert.ok(labels(r).includes('open'));
  const v = at(`${SEQ}SV_LO|`);
  assert.deepEqual(v.items.map((i) => [i.label, i.kind]), [['SV_LOXV', 'valve']]);
  assert.match(v.items[0].detail, /valve · SV-LOXV/);
  const pt = at(`${SEQ}wait_until(PT|`).items.find((i) => i.label === 'PT4');
  assert.match(pt.detail, /sensor · PT4 · psi/);
  assert.match(at(`${SEQ}bb_|`).items[0].detail, /regulator · bb-ox · bang-bang/);
  assert.match(at(`${SEQ}goxP|`).items[0].detail, /GOX purge/);
  const sq = at(`${SEQ}run(seq_h|`);
  assert.match(sq.items[0].detail, /sequence · seq-hotfire/);
  assert.equal(sq.from, `${SEQ}run(`.length);
});

test('without the checker table the names come from the config the way the checker makes them', () => {
  const c = buildCatalog({ config });
  assert.ok(c.tags.some((t) => t.label === 'SV_LOXV' && t.kind === 'valve'));
  assert.ok(c.tags.some((t) => t.label === 'seq_hotfire'));
  assert.equal(scriptName('SV-GOX-PURGE'), 'SV_GOX_PURGE');
  // A tag that is a built-in (a sensor called `log`) is not offered: scripts cannot name it.
  const c2 = buildCatalog({ config: { sensors: [{ id: 'log' }, { id: 'PT1' }] } });
  assert.deepEqual(c2.tags.map((t) => t.label), ['PT1']);
});

test('after a dot: attributes by the kind of object', () => {
  assert.deepEqual(labels(at(`${SEQ}if SV_LOXV.|`)), ['amps', 'energized', 'fault', 'is_closed', 'is_open', 'owner', 'time_in_state']);
  assert.deepEqual(labels(at(`${SEQ}if SV_LOXV.is_|`)), ['is_closed', 'is_open']);
  const reg = at(`${SEQ}bb_ox.|`);
  assert.deepEqual(labels(reg).sort(), ['active', 'deadband', 'disable', 'enable', 'enabled', 'set', 'setpoint']);
  assert.equal(reg.items.find((i) => i.label === 'enable').insert, 'enable(');
  assert.equal(reg.items.find((i) => i.label === 'disable').insert, 'disable()');
  assert.deepEqual(labels(at(`${SEQ}goxPurge.|`)).sort(), ['active', 'disable', 'enable', 'enabled', 'set'], 'a GOX purge loop has no setpoint');
  assert.deepEqual(labels(at(`${SEQ}if seq_hotfire.|`)), ['running']);
  assert.deepEqual(labels(at(`${SEQ}if purge_both.r|`)), ['running'], 'a sequence from the summary');
  assert.equal(at(`${SEQ}if PT4.|`), null, 'a sensor has no attributes');
  assert.equal(at(`${SEQ}if purge_time.|`), null);
  assert.equal(at(`${SEQ}if nothing.|`), null);
  assert.equal(at(`${SEQ}if a.SV_LOXV.|`), null, 'only a plain name before the dot');
});

test('a sequence defined in the text is known before it is saved', () => {
  const text = '@sequence(label="Fresh")\ndef fresh_one():\n    pass\n\n@sequence\ndef other():\n    run(fres';
  const r = completionsAt(text, text.length, ctx);
  assert.deepEqual(r.items.map((i) => [i.label, i.kind]), [['fresh_one', 'sequence']]);
  assert.deepEqual(labels(completionsAt(`${text}h_one.`, text.length + 6, ctx)), ['running']);
});

test('script names: from the summary and from a light parse of the text', () => {
  assert.deepEqual(labels(at(`${SEQ}wait(purge_|`)).sort(), ['purge_both', 'purge_time']);
  assert.ok(labels(at(`${SEQ}TANK|`)).includes('TANK_TRIP_PSI'));
  assert.ok(labels(at(`${SEQ}cou|`)).includes('count'));
  const text = 'LIMIT = 900   # psi\nhold_for = param(2.5, min=1, max=9, units="s")\nticks = 0\n';
  const defs = parseDefinitions(text);
  assert.deepEqual(defs.items.map((i) => [i.label, i.kind]), [['LIMIT', 'const'], ['hold_for', 'param'], ['ticks', 'var']]);
  assert.match(defs.items[1].detail, /default 2.5 · 1 – 9 s/);
  assert.match(defs.items[0].detail, /900/);
  const typed = `${text}@rule\ndef r():\n    if ton(PT4 > LIM`;
  assert.deepEqual(labels(completionsAt(typed, typed.length, ctx)), ['LIMIT']);
  // A rule is not a value: the checker refuses it.
  assert.equal(at(`${SEQ}lox_tank|`), null);
});

test('locals of the unit being typed in, minus what it declares global', () => {
  const text = '@sequence\ndef s():\n    global count\n    target = 3\n    for step in [1, 2]:\n        wait(tar';
  assert.deepEqual(localsAt(text, text.length), ['target', 'step']);
  const r = completionsAt(text, text.length, ctx);
  assert.equal(r.items[0].label, 'target');
  assert.equal(r.items[0].kind, 'local');
});

test('built-ins are offered only where the language accepts them', () => {
  assert.ok(labels(at(`${SEQ}wa|`)).includes('wait'));
  assert.ok(!labels(at(`${RULE}wa|`)).includes('wait'), 'wait is for sequences');
  assert.ok(labels(at(`${RULE}sta|`)).includes('start'));
  assert.ok(!(labels(at(`${SEQ}sta|`))).includes('start'), 'start is for rules');
  assert.ok(labels(at(`${SEQ}wait_u|`)).includes('wait_until'));
  assert.equal(at(`${RULE}wait_u|`), null);
  assert.ok(labels(at(`${SEQ}    with gu|`) ?? at(`${SEQ.replace(/\n    $/, '')}\n    with gu|`)).includes('guard'));
  assert.ok(!labels(at(`${SEQ}gua|`)).includes('guard'), 'guard only after with');
  assert.ok(labels(at(`${SEQ}for i in ran|`)).includes('range'));
  for (const name of ['ton', 'tof', 'rising', 'falling', 'rate', 'avg', 'valid', 'clamp', 'abs', 'min', 'max', 'round', 'log', 'warn', 'abort', 'safe_all', 'pulse', 'close']) {
    assert.ok(labels(at(`${SEQ}${name.slice(0, -1)}|`)).includes(name), name);
  }
  for (const v of ['armed', 'aborted', 'link_ok', 'scan_time']) assert.ok(labels(at(`${RULE}${v.slice(0, 4)}|`)).includes(v), v);
  assert.equal(FUNCTIONS.length, 26, 'the checker has 26 functions besides guard, param, trip, permit and range');
});

test('what a top-level line takes: trip, permit, param, def; a condition inside them', () => {
  assert.ok(labels(completionsAt('tri', 3, ctx)).includes('trip'));
  assert.ok(labels(completionsAt('perm', 4, ctx)).includes('permit'));
  assert.ok(labels(completionsAt('d', 1, ctx)).includes('def'));
  assert.equal(completionsAt('wai', 3, ctx), null, 'no wait at the top level');
  assert.ok(labels(completionsAt('x = par', 7, ctx)).includes('param'));
  const t = 'trip(PT4 > 100 and SV_LO';
  assert.deepEqual(labels(completionsAt(t, t.length, ctx)), ['SV_LOXV']);
  const t2 = 'trip(av';
  const r = completionsAt(t2, t2.length, ctx);
  assert.ok(labels(r).includes('avg') && !labels(r).includes('open'), 'a condition takes no commands');
  const t3 = 'permit(MV_LOX, to="open", when=SV_LOXV.is_o';
  assert.deepEqual(labels(completionsAt(t3, t3.length, ctx)), ['is_open']);
});

test('decorators after @, and keyword arguments inside a call', () => {
  assert.deepEqual(labels(completionsAt('@', 1, ctx)), ['rule', 'sequence', 'when']);
  assert.deepEqual(labels(completionsAt('@se', 3, ctx)), ['sequence']);
  const d = '@sequence(la';
  assert.equal(labels(completionsAt(d, d.length, ctx))[0], 'label');
  assert.equal(completionsAt(d, d.length, ctx).items[0].insert, 'label=');
  const d2 = '@sequence(label="x",\n    requires';
  assert.deepEqual(labels(completionsAt(d2, d2.length, ctx))[0], 'requires_arm');
  const r = at(`${SEQ}bb_ox.enable(set|`);
  assert.equal(r.items[0].label, 'setpoint');
  assert.equal(r.items[0].insert, 'setpoint=');
  assert.equal(labels(at(`${SEQ}goxPurge.enable(op|`))[0], 'open_at');
  assert.ok(labels(at(`${SEQ}wait_until(PT4 > 5, tim|`)).includes('timeout'));
  const g = `${SEQ}with guard(PT4 < 9, me|`;
  assert.equal(at(g).items[0].label, 'message');
  // After `=` it is a value, not another argument name.
  assert.ok(!labels(at(`${SEQ}bb_ox.enable(setpoint=set|`)).includes('setpoint='));
});

test('nothing inside a comment or a string; names inside an f-string brace', () => {
  assert.equal(at(`${SEQ}# SV_LO|`), null);
  assert.equal(at(`${SEQ}log("SV_LO|`), null);
  assert.equal(at(`${SEQ}log('SV_LO|`), null);
  assert.equal(at('"""a docstring about SV_LO|'), null);
  assert.equal(at('"""doc\nSV_LO\n"""\nd|')?.items.length > 0, true, 'a closed docstring ends');
  assert.deepEqual(labels(at(`${SEQ}log(f"tank {PT|`)), ['PT4']);
  assert.equal(at(`${SEQ}log(f"tank {PT4:.1|`), null, 'not in a format spec');
  assert.deepEqual(labels(at(`${SEQ}log(f"tank {PT4} then SV_L|`) ?? { items: [] }), []);
  assert.equal(at(`${SEQ}x = 1  # note\n    SV_LOX|`)?.items[0].label, 'SV_LOXV', 'a comment ends at the line');
  assert.equal(scanContext('x = "a # b" + y', 15).mode, 'code', 'a # inside a string is not a comment');
});

test('no popup for nothing typed, a number, a new name, or an import', () => {
  assert.equal(at(`${SEQ}|`), null);
  assert.equal(at(`${SEQ}x = 12|`), null);
  assert.equal(at('def fo|'), null);
  assert.equal(at('from stand|'), null);
  assert.equal(at(`${SEQ}for ste|`), null);
  assert.equal(at(`${SEQ}SV_LOXV|`), null, 'the one match is what is typed');
});

test('Ctrl+Space offers everything allowed here, even with nothing typed', () => {
  const r = at(`${SEQ}|`, { explicit: true });
  assert.ok(labels(r).includes('open') && labels(r).includes('SV_LOXV') && labels(r).includes('PT4'));
  assert.equal(r.prefix, '');
  assert.ok(labels(at(`${SEQ}SV_LOXV|`, { explicit: true })).includes('SV_LOXV'));
  assert.deepEqual(labels(at(`${SEQ}bb_ox.|`, { explicit: true })).length, 7);
});

test('ranking: exact, then prefix, then the same ignoring case, then contains', () => {
  const r = at(`${SEQ}PT|`);
  assert.equal(r.items[0].label, 'PT4');
  const l = at(`${SEQ}lox|`);
  assert.ok(labels(l).includes('MV_LOX') && labels(l).includes('SV_LOXV'), 'matches inside a name too');
  const sorted = labels(at(`${SEQ}MV_LOX|`));
  assert.deepEqual(sorted, [], 'exactly one match and it is what is typed');
});

test('unitAt: which unit the caret is in', () => {
  assert.equal(unitAt('x = 1\n', 6).kind, null);
  assert.equal(unitAt('@sequence\ndef s():\n    a', 24).kind, 'sequence');
  assert.equal(unitAt('@rule(armed_only=True)\ndef r():\n    a', 38).kind, 'rule');
  assert.equal(unitAt('@when(PT4 > 1, hold=1)\ndef w():\n    a', 40).kind, 'rule');
  assert.equal(unitAt('def f():\n    a', 13).kind, 'unknown');
  const multi = '@sequence(label="x",\n          confirm=True)\ndef s():\n    a';
  assert.equal(unitAt(multi, multi.length).kind, 'sequence');
  const after = '@sequence\ndef s():\n    pass\n\ntrip(';
  assert.equal(unitAt(after, after.length).kind, null, 'a column-0 line is top level again');
  const noBlank = '@sequence\ndef a():\n    pass\n@rule\ndef b():\n    x';
  assert.equal(unitAt(noBlank, noBlank.length).kind, 'rule');
  const adjacent = '@sequence\ndef a():\n    pass\ndef b():\n    x';
  assert.equal(unitAt(adjacent, adjacent.length).kind, 'unknown', 'a def with no decorator is not the sequence above');
});

import { acceptText } from './script-complete.js';

test('accepting does not double a paren or an equals sign that is already there', () => {
  const open = { insert: 'open(' };
  assert.equal(acceptText(open, ''), 'open(');
  assert.equal(acceptText(open, '('), 'open');
  assert.equal(acceptText({ insert: 'safe_all()' }, '('), 'safe_all');
  assert.equal(acceptText({ insert: 'setpoint=' }, '='), 'setpoint');
  assert.equal(acceptText({ insert: 'PT4' }, '('), 'PT4');
});
