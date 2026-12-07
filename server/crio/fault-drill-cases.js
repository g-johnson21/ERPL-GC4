/**
 * fault-drill-cases.js — the ABORT drills (7 and 8) as functions of the stand, shared by
 * fault-drills-abort-draco.test.js and fault-drills-abort-moe.test.js so each stand has a file
 * of its own (they run in parallel, and the MOE ones take longer). Not a test file itself.
 */
import assert from 'node:assert/strict';

import {
  SKIP_PYTHON, STANDS, startDrillStack, plantProblems, abortProblems, abortExpectation, dumpLog, until, sleep,
  energizedState,
} from './fault-drill-harness.js';

const opts = { skip: SKIP_PYTHON, timeout: 90000 };

/**
 * Moments in the hot fire, taken from its own step times (config/stand.json, config/moe.json):
 *   Draco  0 purge open, 0.1 MV-LOX open, 0.4 MV-F open, 1.4 regulators retuned, 7.8 purge opens, 7.9 MV-LOX
 *          closed + regulators off + CUTOFF, 8.2 MV-F closed, 11.4 purge closed
 *   MOE    0.5 MOV open, 0.8 MFV open (gate on LOX-ENGINE-PT), 15.8 MOV closed, 16.1 MFV closed
 */
const PHASES = {
  draco: [
    { name: 'before ignition (after the ox lead is commanded, before the fuel main)', t: 0.25 },
    { name: 'during the burn', t: 4.5 },
    { name: 'during shutdown and purge', t: 8.6 },
  ],
  moe: [
    { name: 'before ignition (before the main valves are commanded)', t: 0.3 },
    { name: 'during the burn', t: 6 },
    { name: 'during shutdown (after MOV closes, before MFV closes)', t: 15.9 },
  ],
};

const logged = (h, re) => h.stand.events.some((e) => re.test(e.message));

/** Moves the plant made after `t0` that ENERGIZE a coil of a valve the abort sequence does not name. */
function strayEnergizing(h, t0) {
  const named = new Set(Object.keys(abortExpectation(h.cfg).named));
  const byId = new Map(h.cfg.valves.map((v) => [v.id, v]));
  return h.mon.events.filter((e) => e.t > t0 && !named.has(e.id) && e.state === energizedState(byId.get(e.id)));
}

/**
 * The drill plant is unpressurized, so a hot-fire gate on a real pressure (MOE's MFV waits for
 * LOX-ENGINE-PT > 50) can never pass there and the sequence aborts itself at the gate. These drills
 * test ABORT at a moment in the burn, not the gate, so the config copy caps such thresholds at 5.
 */
export function relaxHotfireGates(raw, hotfireId) {
  const seq = raw.autosequences.find((q) => q.id === hotfireId);
  for (const step of seq?.steps ?? []) {
    for (const c of step.gate?.conditions ?? []) {
      if ((c.op === '>' || c.op === '>=') && c.value > 5) c.value = 5;
    }
  }
}

export function defineHotfireAbortDrills(test, standName) {
  const label = standName.toUpperCase();
  const profile = STANDS[standName];
  PHASES[standName].forEach((phase, i) => {
    test(`drill 7${'abc'[i]} [${label}]: ABORT ${phase.name} (hot fire t=${phase.t}s) -> the abort sequence runs, nothing from the hot fire runs after it, clearing leaves the stand disarmed and de-energized`, opts, async (t) => {
      const h = await startDrillStack(t, { stand: standName, mutate: (raw) => relaxHotfireGates(raw, profile.hotfire) });
      const { plant, mon, cfg } = h;
      await h.arm();
      await h.startRegulators();
      const res = await h.stand.sequencer.start(profile.hotfire, 'operator');
      assert.equal(res.ok, true, res.error);
      assert.ok(await until(() => h.snap().sequence.running && h.snap().sequence.id === profile.hotfire, 2000), 'the hot fire never started');
      assert.ok(await until(() => h.snap().sequence.t >= phase.t, 20000, 5), `the hot fire never reached t=${phase.t}`);
      const reached = h.snap().sequence.t;
      assert.ok(reached < phase.t + 0.8, `the hot fire was already ${reached.toFixed(2)} s in; the moment was missed`);

      const abortRes = await h.stand.abort(`drill: abort ${phase.name}`, 'operator');
      assert.equal(abortRes.ok, true, abortRes.error);
      const abortedAt = performance.now();
      assert.ok(await until(() => h.snap().abort.active, 1000));
      // The hot fire is replaced by the abort sequence, and does not run another step.
      assert.ok(await until(() => h.snap().sequence.id === 'seq-abort', 2000), 'the abort sequence did not start' + dumpLog(h));
      assert.ok(await until(() => logged(h, /SEQUENCE COMPLETE: ABORT/), 10000), 'the abort sequence never completed' + dumpLog(h));
      await sleep(400);
      const abortIdx = h.stand.events.findIndex((e) => /\*\*\* ABORT \*\*\*/.test(e.message));
      assert.ok(abortIdx >= 0);
      const hotAfter = h.stand.events.slice(abortIdx + 1).filter((e) => /^T\+\d/.test(e.message) && /hotfire/.test(e.source ?? ''));
      assert.deepEqual(hotAfter.map((e) => e.message), [], 'the hot fire ran a step after the ABORT');
      assert.equal(h.snap().sequence.running, false);
      assert.equal(h.regsOff(), true, 'a regulator is on after the abort');

      // The plant: the abort sequence's valves are where it put them, nothing else was energized after the abort.
      assert.deepEqual(abortProblems(plant, cfg, 'named'), []);
      assert.deepEqual(strayEnergizing(h, abortedAt + 100).map((e) => `${e.id} -> ${e.state}`), [], 'the plant energized a valve after the abort that the abort sequence does not name');
      assert.equal(h.snap().armed, true, 'ABORT latched but is the stand disarmed already?');
      assert.equal(h.snap().abort.active, true);

      // A phase-specific check: before ignition nothing past the point reached was ever commanded.
      if (standName === 'draco' && i === 0) {
        assert.equal(mon.events.some((e) => e.id === 'MV-F' && e.state === 'open'), false, 'MV-F (fuel main) opened although the abort came before its step');
      }
      // Clearing it disarms and de-energizes everything.
      const cleared = await h.stand.clearAbort('operator');
      assert.equal(cleared.ok, true, cleared.error);
      assert.ok(await until(() => !plant.arm, 1500), 'the stand was still armed after the abort was cleared');
      assert.equal(h.snap().abort.active, false);
      assert.equal(h.snap().armed, false);
      assert.deepEqual(plantProblems(plant, cfg, { mode: 'rest' }), []);
      assert.deepEqual(plantProblems(plant, cfg, { mode: 'safe' }), []);
      assert.deepEqual(mon.violations, []);
    });
  });

  // The abort sequence names only some valves; every valve also has an `abortState`. ABORT drives the valves the
  // sequence does not name to their abortState up front, and the sequence moves the ones it names.
  test(`drill 7d [${label}]: after an ABORT while armed, EVERY valve is at its abortState (including valves the abort sequence does not name)`,
    opts, async (t) => {
    const h = await startDrillStack(t, { stand: standName });
    const { plant, cfg } = h;
    await h.arm();
    // Leave every valve away from its abortState first: the worst case an operator can have set up.
    for (const v of cfg.valves) {
      const away = (v.abortState ?? v.safeState) === 'open' ? 'closed' : 'open';
      const res = await h.stand.commandValve(v.id, away, { source: 'operator' });
      if (!res.ok) continue;   // e.g. a valve a permit or the wiring refuses; the rest still make the point
    }
    const res = await h.stand.abort('drill: abortState coverage', 'operator');
    assert.equal(res.ok, true, res.error);
    assert.ok(await until(() => logged(h, /SEQUENCE COMPLETE: ABORT/), 10000), 'the abort sequence never completed');
    await sleep(300);
    assert.deepEqual(abortProblems(plant, cfg, 'named'), [], 'the abort sequence itself did not leave its valves where it says');
    assert.deepEqual(abortProblems(plant, cfg, 'others'), [], 'valves outside the abort sequence are not at their abortState while the stand is still armed');
  });
}

export function defineThresholdDrill(test, standName) {
  const label = standName.toUpperCase();
  const profile = STANDS[standName];
  test(`drill 8 [${label}]: a tank driven past its abortAbove by the physics -> stand-wide ABORT latches, regulators stop, the abort sequence vents it, clearing disarms`, { ...opts, timeout: 120000 }, async (t) => {
    const h = await startDrillStack(t, { stand: standName });
    const { plant, mon, cfg } = h;
    const bb = cfg.bangbang.find((b) => b.id === 'bb-ox');
    const limit = bb.abortAbove;
    assert.ok(limit > 0, 'bb-ox has no abortAbove in this config');
    await h.arm();
    const cmd = async (id, state) => {
      const r = await h.stand.commandValve(id, state, { source: 'operator' });
      assert.equal(r.ok, true, `${id} -> ${state}: ${r.error}`);
    };
    // A second regulator keeps running on the other tank, to be stopped by the abort.
    const other = 'bb-fuel';
    const res = await h.stand.bangbang.set(other, { enabled: true }, 'operator');
    assert.equal(res.ok, true, res.error);
    // Drive the LOX tank with the operator's own valves, with its regulator OFF: seal the vent and open the pressurant.
    if (standName === 'draco') {
      await cmd('SV-LOXV', 'closed');
      await cmd('SV-LOXBB', 'open');
    } else {
      // MOE: the tank is fed from the GN2 bus, which is filled from the ground first (about 25 s of simulated time).
      await cmd('GN2-VENT', 'closed');
      await cmd('GND-GN2-VENT', 'closed');
      await cmd('GND-GN2-PRESS', 'open');
      await cmd('GN2-BB-PRESS', 'open');
      await cmd('LOX-VENT', 'closed');
      await cmd('LOX-PRESS', 'open');
    }
    assert.ok(await until(() => h.snap().abort.active, 90000, 50),
      `${profile.tankSensor} never reached ${limit} (now ${h.snap().sensors[profile.tankSensor].v})` + dumpLog(h));
    const reading = plant.driver.read()[profile.tankSensor];
    assert.ok(h.stand.events.some((e) => /abort threshold/.test(e.message)), 'the abort did not name the threshold');
    assert.match(h.snap().abort.reason, new RegExp(`${profile.tankSensor}`));
    // Regulators stop.
    assert.ok(await until(() => h.regsOff(), 1000), 'a regulator is still on after the threshold abort');
    assert.ok(await until(() => logged(h, /SEQUENCE COMPLETE: ABORT/), 12000), 'the abort sequence never completed' + dumpLog(h));
    await sleep(300);
    assert.deepEqual(abortProblems(plant, cfg, 'named'), []);
    assert.ok(profile.regValves.every((id) => plant.driver.valveState.get(id) === 'closed'), 'a pressurant valve is open after the abort');
    // The physics answered: the vent is open and the tank falls well below the threshold; the ABORT stays latched meanwhile.
    assert.ok(await until(() => plant.driver.read()[profile.tankSensor] < limit * 0.9, 15000), `the tank (${reading.toFixed?.(0)}) never came down after the vent opened`);
    assert.equal(h.snap().abort.active, true, 'the abort un-latched by itself');
    assert.equal(h.snap().armed, true);
    const cleared = await h.stand.clearAbort('operator');
    assert.equal(cleared.ok, true, cleared.error);
    assert.ok(await until(() => !plant.arm, 1500));
    assert.deepEqual(plantProblems(plant, cfg, { mode: 'rest' }), []);
    assert.deepEqual(mon.violations, []);
  });
}
