/**
 * Tests for the cRIO wiring rules (the `crio` section of a hardware file).
 *
 *   node --test public/js/crio-wiring-model.test.js
 *
 * Run against the real example file and stand config: the thing worth
 * catching is an edit that leaves the wiring and the stand disagreeing, or a
 * file the controller (crio/controller/wiring.py, same rules) would refuse.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  validateCrioWiring, resolveCrio, stripComments, syncCrioEntries, setSensorChannel, setValveLine,
  setSpecialLine, setValveSense, setModuleSlot, removeFromCrio, renameInCrio, crioSummary, modulesFor,
  sensorAssignment, ownerOfLine, crioInventory, setSensorMeta,
} from './crio-wiring-model.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const load = (f) => JSON.parse(fs.readFileSync(path.join(ROOT, 'config', f), 'utf8'));
const example = () => ({ cfg: load('stand.json'), hw: load('hardware-crio.example.json') });
const has = (errors, text) => assert.ok(errors.some((e) => e.includes(text)), `${text} not in ${JSON.stringify(errors)}`);

test('the example file validates against the Draco stand, has the measured slots, and assigns no channels', () => {
  const { cfg, hw } = example();
  assert.deepEqual(validateCrioWiring(hw, cfg), []);
  assert.equal(hw.crio.modules.length, 7);
  assert.deepEqual(hw.crio.modules.map((m) => m.product),
    ['NI-9476', 'NI-9205', 'NI-9208', 'NI-9208', 'NI-9211', 'NI-9211', 'NI-9237']);
  // Slots as the cRIO-9047 reported them on the bench (2026-11-16): Mod1..Mod7.
  assert.deepEqual(hw.crio.modules.map((m) => m.slot), [1, 2, 3, 4, 5, 6, 7]);
  assert.deepEqual(Object.keys(hw.crio.sensors).sort(), cfg.sensors.map((s) => s.id).sort());
  assert.deepEqual(Object.keys(hw.crio.valves).sort(), cfg.valves.map((v) => v.id).sort());
  const s = crioSummary(hw, cfg);
  assert.equal(s.sensorsAssigned, 0);
  assert.equal(s.valvesWired, 0);
  assert.equal(s.armLine, null);
  assert.equal(hw.crio.valves['SV-FBB'].shuntOhms, 0.1);
});

test('the bundle gets the section without its comments, and nothing for a legacy file', () => {
  const { hw } = example();
  const section = resolveCrio(hw);
  assert.ok(!JSON.stringify(section).includes('_comment'));
  assert.ok(!('_chassis' in section));
  assert.ok(!('_rangeV' in section.modules[1]));
  assert.equal(section.modules[1].rangeV, 1);
  assert.equal(resolveCrio(load('hardware.json')), null);
  assert.deepEqual(stripComments({ a: 1, _b: 2, c: [{ _d: 1, e: 2 }] }), { a: 1, c: [{ e: 2 }] });
});

test('every mistake that would read or drive the wrong thing is refused', () => {
  const bad = (mutate, text) => {
    const { cfg, hw } = example();
    // A working assignment to break.
    setSensorChannel(hw, 'PT1', 'pt', 3);
    setSensorChannel(hw, 'PT2', 'ptFast', 0);
    setValveLine(hw, 'SV-LOXBB', 2);
    setValveLine(hw, 'SV-FBB', 3);
    setValveSense(hw, 'SV-LOXBB', 0);
    setValveSense(hw, 'SV-FBB', 1);
    hw.crio.modules.forEach((m, i) => { m.slot = i + 1; });
    assert.deepEqual(validateCrioWiring(hw, cfg), [], 'the baseline must be valid');
    mutate(hw.crio);
    has(validateCrioWiring(hw, cfg), text);
  };
  bad((c) => { c.valves['SV-FBB'].line = 2; }, 'both on relay line 2');
  bad((c) => { c.armLine = 2; }, 'armLine is line 2');
  bad((c) => { c.armLine = 4; c.deadmanLine = 4; }, 'same line');
  bad((c) => { c.valves['SV-FBB'].line = 32; }, 'not an NI-9476 line');
  bad((c) => { c.valves['SV-FBB'].senseChannel = 9; }, 'not a differential NI-9205 input');
  bad((c) => { c.valves['SV-FBB'].senseChannel = 0; }, 'both on coil-sense channel 0');
  bad((c) => { c.valves['SV-FBB'].shuntOhms = 0; }, 'shuntOhms');
  bad((c) => { c.sensors.PT1.channel = 16; }, 'not an input of NI-9208');
  bad((c) => { c.sensors.PT1.module = 'nope'; }, 'not in the module list');
  bad((c) => { c.sensors.PT1.module = 'relays'; }, 'cannot carry a sensor');
  bad((c) => { c.sensors.PT2.module = 'pt'; c.sensors.PT2.channel = 3; }, 'both on pt channel 3');
  bad((c) => { c.sensors.PT1.channel = null; }, 'both module and channel');
  bad((c) => { c.sensors.PT1.maxPsi = -1; }, 'maxPsi');
  bad((c) => { c.sensors.TC1.type = 'Q'; }, 'thermocouple type');
  bad((c) => { c.sensors.LC1.capacityLbf = 100; c.sensors.LC1.ratedMvPerV = null; c.sensors.LC1.slope = undefined; c.sensors.LC1.module = 'lc'; c.sensors.LC1.channel = 0; }, 'ratedMvPerV');
  bad((c) => { c.modules[2].slot = 1; }, 'both in slot 1');
  bad((c) => { c.modules[3].product = 'NI-9205'; }, 'needs a NI-9208');
  bad((c) => { c.modules[1].rangeV = 3; }, 'rangeV');
  bad((c) => { c.sensors.GHOST = { module: null, channel: null }; }, 'not a defined sensor');
  bad((c) => { c.valves.GHOST = { line: null }; }, 'not a defined valve');
  bad((c) => { c.modules = c.modules.filter((m) => m.role !== 'relays'); }, 'no module with the role relays');
});

test('two modules of one model need slots once something is assigned on them, and not before', () => {
  const { cfg, hw } = example();
  // The example now carries real slots; blank the two NI-9208s to test the rule.
  for (const m of hw.crio.modules) if (m.role === 'pt' || m.role === 'ptFast') m.slot = null;
  assert.deepEqual(validateCrioWiring(hw, cfg), []);
  setSensorChannel(hw, 'PT1', 'pt', 0);
  has(validateCrioWiring(hw, cfg), 'shares its model with another module');
  setModuleSlot(hw, 'pt', 3);
  assert.deepEqual(validateCrioWiring(hw, cfg), []);
});

test('assigning moves whatever was there, and the form can say what it displaced', () => {
  const { cfg, hw } = example();
  assert.equal(setSensorChannel(hw, 'PT1', 'pt', 3), null);
  assert.equal(setSensorChannel(hw, 'PT2', 'pt', 3), 'PT1');
  assert.equal(sensorAssignment(hw, 'PT1'), null);
  assert.deepEqual(sensorAssignment(hw, 'PT2'), { module: 'pt', channel: 3 });

  assert.equal(setValveLine(hw, 'SV-LOXBB', 5), null);
  assert.equal(setValveLine(hw, 'SV-FBB', 5), 'SV-LOXBB');
  assert.equal(hw.crio.valves['SV-LOXBB'].line, null);
  assert.equal(setSpecialLine(hw, 'armLine', 5), 'SV-FBB');
  assert.equal(setValveLine(hw, 'SV-FBB', 5), 'armLine');
  assert.equal(hw.crio.armLine, null);
  assert.equal(ownerOfLine(hw, 5), 'SV-FBB');

  assert.equal(setValveSense(hw, 'SV-FBB', 0), null);
  assert.equal(setValveSense(hw, 'SV-LOXBB', 0), 'SV-FBB');
  assert.equal(hw.crio.valves['SV-FBB'].senseChannel, null);

  setModuleSlot(hw, 'pt', 3);
  assert.equal(setModuleSlot(hw, 'ptFast', 3), 'pt');
  assert.equal(hw.crio.modules.find((m) => m.id === 'pt').slot, null);
  // PT2 sits on `pt`, which just lost its slot while sharing a model with `ptFast`: the form must say so.
  has(validateCrioWiring(hw, cfg), 'shares its model');
});

test('the module choices follow the sensor kind', () => {
  const { hw } = example();
  assert.deepEqual(modulesFor(hw, 'pressure').map((m) => m.id), ['pt', 'ptFast']);
  assert.deepEqual(modulesFor(hw, 'temperature').map((m) => m.id), ['tc1', 'tc2']);
  assert.deepEqual(modulesFor(hw, 'force').map((m) => m.id), ['lc']);
  assert.deepEqual(modulesFor(hw, 'flow').map((m) => m.id), ['pt', 'ptFast']);
  const inv = crioInventory(hw);
  assert.deepEqual(inv.find((m) => m.id === 'relays').lines.length, 32);
  assert.equal(inv.find((m) => m.id === 'coilSense').channels.length, 16);
});

test('new and removed sensors and valves keep the wiring in step with the stand', () => {
  const { cfg, hw } = example();
  cfg.sensors.push({ id: 'PTNEW', kind: 'pressure' }, { id: 'TCNEW', kind: 'temperature' });
  cfg.valves.push({ id: 'VNEW' });
  cfg.sensors = cfg.sensors.filter((s) => s.id !== 'PT1');
  assert.equal(syncCrioEntries(hw, cfg), true);
  assert.deepEqual(hw.crio.sensors.PTNEW, { module: null, channel: null, maxPsi: null, zeroMa: 4 });
  assert.equal(hw.crio.sensors.TCNEW.type, 'K');
  assert.deepEqual(hw.crio.valves.VNEW, { line: null, senseChannel: null, shuntOhms: 0.1 });
  assert.ok(!('PT1' in hw.crio.sensors));
  assert.equal(syncCrioEntries(hw, cfg), false);
  assert.deepEqual(validateCrioWiring(hw, cfg), []);

  renameInCrio(hw, 'VNEW', 'VNEW2');
  assert.ok(hw.crio.valves.VNEW2 && !hw.crio.valves.VNEW);
  removeFromCrio(hw, 'VNEW2');
  assert.ok(!hw.crio.valves.VNEW2);
  setSensorMeta(hw, 'PT2', { maxPsi: 2500, zeroMa: undefined });
  assert.equal(hw.crio.sensors.PT2.maxPsi, 2500);
  assert.ok(!('zeroMa' in hw.crio.sensors.PT2));
});
