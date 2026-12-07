/**
 * Fault drill 9: rapid and racing operator actions (docs/crio/fault-drills.md).
 *
 *   node --test server/crio/fault-drills-rapid.test.js
 *
 * Every drill runs with the PlantMonitor sampling the simulated plant every 4 ms and watching every output image the
 * controller sends it: the pass condition is that at no instant the plant observed was a coil energized while the ARM
 * relay was open, and that nothing the stand refused after an ABORT was applied.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  SKIP_PYTHON, STANDS, startDrillStack, drillSequences, plantProblems, abortProblems, abortExpectation, dumpLog, until, sleep,
  energizedState,
} from './fault-drill-harness.js';

const opts = { skip: SKIP_PYTHON, timeout: 120000 };
const logged = (h, re) => h.stand.events.some((e) => re.test(e.message));

/** A small seeded generator, so a failing run can be replayed. */
function prng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

for (const standName of Object.keys(STANDS)) {
  const label = standName.toUpperCase();
  const profile = STANDS[standName];

  test(`drill 9a [${label}]: ARM, DISARM, valve commands and SAFE ALL interleaved quickly -> no coil energized while the relay was open, and the operator's view ends equal to the plant's`, opts, async (t) => {
    const h = await startDrillStack(t, { stand: standName });
    const { plant, mon, cfg } = h;
    const rand = prng(20260101);
    const ids = profile.hold;
    const byId = new Map(cfg.valves.map((v) => [v.id, v]));
    const pending = [];
    const outcomes = { armOk: 0, armRefused: 0, valveOk: 0, valveRefused: 0 };
    const issue = (kind) => {
      if (kind === 'arm') pending.push(h.stand.setArmed(true, 'operator').then((r) => { r.ok ? outcomes.armOk++ : outcomes.armRefused++; }));
      else if (kind === 'disarm') pending.push(h.stand.setArmed(false, 'operator').then(() => { outcomes.armOk++; }));
      else if (kind === 'safe') pending.push(h.stand.safeAll('operator'));
      else {
        const id = ids[Math.floor(rand() * ids.length)];
        const v = byId.get(id);
        const state = kind === 'open' ? energizedState(v) : v.safeState;
        pending.push(h.stand.commandValve(id, state, { source: 'operator' }).then((r) => { r.ok ? outcomes.valveOk++ : outcomes.valveRefused++; }));
      }
    };
    for (let round = 0; round < 3; round++) {
      for (let i = 0; i < 70; i++) {
        const r = rand();
        issue(r < 0.2 ? 'arm' : r < 0.36 ? 'disarm' : r < 0.42 ? 'safe' : r < 0.72 ? 'open' : 'closed');
        // Sometimes back to back in the same scan, sometimes a scan or two apart.
        const gap = rand();
        if (gap < 0.35) await sleep(0); else if (gap < 0.8) await sleep(Math.floor(rand() * 12)); else await sleep(15 + Math.floor(rand() * 25));
      }
      await Promise.allSettled(pending);
      assert.deepEqual(mon.violations, [], `round ${round}: a coil was energized with the ARM relay open`);
    }
    await Promise.allSettled(pending);
    assert.ok(outcomes.valveOk > 20 && outcomes.valveRefused > 5, `the run did not mix accepted and refused valve commands: ${JSON.stringify(outcomes)}`);
    assert.ok(outcomes.armOk > 10, JSON.stringify(outcomes));
    await sleep(400);
    // The operator's view equals the plant's (valves and ARM), however the interleaving fell.
    assert.equal(h.snap().armed, plant.arm, 'GC and the plant disagree about ARM');
    for (const v of cfg.valves) assert.equal(h.snap().valves[v.id].state, plant.driver.valveState.get(v.id), `${v.id}: GC's view differs from the plant`);
    if (!plant.arm) assert.deepEqual(plantProblems(plant, cfg, { mode: 'rest' }), []);
    // DISARM at the end leaves nothing energized.
    assert.equal((await h.stand.setArmed(false, 'operator')).ok, true);
    assert.ok(await until(() => !plant.arm, 1000));
    assert.deepEqual(plantProblems(plant, cfg, { mode: 'rest' }), []);
    assert.deepEqual(mon.violations, []);
    assert.ok(mon.samples > 200, 'the plant monitor barely sampled');
  });

  // A sequence start racing an ABORT, both ways round and at several gaps. Whatever order the controller sees them
  // in, after the ABORT is latched no step of the hot fire runs, a start that arrives after it is refused, and the
  // plant is never driven to energize a valve the abort sequence does not name.
  const races = [
    { name: 'start then abort, same instant', first: 'start', gap: 0 },
    { name: 'start then abort, 10 ms later', first: 'start', gap: 10 },
    { name: 'start then abort, 40 ms later', first: 'start', gap: 40 },
    { name: 'abort then start, same instant', first: 'abort', gap: 0 },
    { name: 'abort then start, 10 ms later', first: 'abort', gap: 10 },
  ];
  test(`drill 9b [${label}]: a sequence start racing ABORT (${races.length} orderings) -> the abort wins every time, nothing the abort refuses is applied`, { ...opts, timeout: 240000 }, async (t) => {
    const h = await startDrillStack(t, { stand: standName });
    const { plant, mon, cfg } = h;
    const named = new Set(Object.keys(abortExpectation(cfg).named));
    const byId = new Map(cfg.valves.map((v) => [v.id, v]));
    for (const race of races) {
      await h.arm();
      const startedAt = performance.now();
      const mark = h.stand.events.length;
      const doStart = () => h.stand.sequencer.start(profile.hotfire, 'operator');
      const doAbort = () => h.stand.abort(`drill: ${race.name}`, 'operator');
      let startRes;
      let abortRes;
      if (race.first === 'start') {
        const p1 = doStart();
        if (race.gap) await sleep(race.gap);
        const p2 = doAbort();
        [startRes, abortRes] = await Promise.all([p1, p2]);
      } else {
        const p1 = doAbort();
        if (race.gap) await sleep(race.gap);
        const p2 = doStart();
        [abortRes, startRes] = await Promise.all([p1, p2]);
      }
      const repliedAt = performance.now();
      assert.equal(abortRes.ok, true, `${race.name}: ${abortRes.error}`);
      assert.ok(await until(() => h.snap().abort.active, 1500), `${race.name}: not latched`);
      if (race.first === 'abort') {
        assert.equal(startRes.ok, false, `${race.name}: a start sent after the ABORT was accepted`);
        assert.match(startRes.error, /ABORT|abort/, `${race.name}: refused for the wrong reason: ${startRes.error}`);
      }
      assert.ok(await until(() => logged(h, /SEQUENCE COMPLETE: ABORT/) && !h.snap().sequence.running, 12000), `${race.name}: the abort sequence never completed` + dumpLog(h));
      await sleep(300);
      const events = h.stand.events.slice(mark);
      const abortIdx = events.findIndex((e) => /\*\*\* ABORT \*\*\*/.test(e.message));
      assert.ok(abortIdx >= 0, `${race.name}: no ABORT line`);
      const hotAfter = events.slice(abortIdx + 1).filter((e) => /hotfire/.test(e.source ?? '') && /^T\+\d/.test(e.message));
      assert.deepEqual(hotAfter.map((e) => e.message), [], `${race.name}: the hot fire ran a step after the ABORT`);
      const operatorAfter = events.slice(abortIdx + 1).filter((e) => e.level === 'command' && /^operator@/.test(e.source ?? '') && /-> (OPEN|CLOSED)/.test(e.message));
      assert.deepEqual(operatorAfter.map((e) => e.message), [], `${race.name}: an operator valve command was applied after the ABORT`);
      assert.equal(h.snap().sequence.running, false);
      assert.deepEqual(abortProblems(plant, cfg, 'named'), [], race.name);
      // No coil of a valve outside the abort sequence was energized after the abort had replied (+ a scan of slack).
      const stray = mon.events.filter((e) => e.t > repliedAt + 100 && e.t > startedAt && !named.has(e.id) && e.state === energizedState(byId.get(e.id)));
      assert.deepEqual(stray.map((e) => `${e.id}->${e.state}`), [], `${race.name}: the plant energized something after the abort`);
      const cleared = await h.stand.clearAbort('operator');
      assert.equal(cleared.ok, true, `${race.name}: ${cleared.error}`);
      assert.ok(await until(() => !plant.arm, 1500));
      assert.deepEqual(plantProblems(plant, cfg, { mode: 'rest' }), [], race.name);
      assert.deepEqual(mon.violations, [], race.name);
    }
  });

  test(`drill 9c [${label}]: a configuration sync arriving mid-sequence -> the running sequence is untouched, nothing is disarmed or re-wired, the change is taken when it is allowed`, opts, async (t) => {
    const h = await startDrillStack(t, { stand: standName, sequences: drillSequences(profile, { endAt: 5 }) });
    const { plant, mon, cfg } = h;
    const [a, b] = profile.runValves;
    await h.arm();
    assert.equal((await h.stand.sequencer.start('seq-drill-run', 'operator')).ok, true);
    assert.ok(await until(() => h.snap().sequence.running && plant.driver.valveState.get(b) === 'open', 3000));
    assert.ok(await until(() => profile.regs.every((id) => h.snap().controllers[id]?.enabled), 3000));
    const hashBefore = h.stand.nodes[0].bundleHash;

    // (i) a sequences-only change while the sequence runs, then (ii) a regulator change that needs a disarm.
    const live = h.stand.configStore.get();
    live.autosequences.find((s) => s.id === 'seq-drill-run').steps.find((s) => s.action === 'log' && /done/.test(s.message)).message = 'drill sequence done v2';
    h.stand.configStore.emit('reload', live, ['autosequences']);
    await sleep(150);
    live.bangbang[0].setpoint += 5;
    h.stand.configStore.emit('reload', live, ['bangbang']);
    await sleep(300);
    // Mid-sequence: still running, still armed, its regulators still on, its valves where the timeline put them.
    assert.equal(h.snap().sequence.running, true, 'the sync stopped the running sequence');
    assert.equal(plant.arm, true, 'the sync disarmed the stand');
    assert.ok(profile.regs.every((id) => h.snap().controllers[id].enabled), 'the sync turned a regulator off');
    assert.equal(plant.driver.valveState.get(b), 'open');
    assert.equal(h.stand.nodes[0].bundleHash, hashBefore, 'the controller activated a new configuration mid-sequence');
    assert.equal(h.snap().driver.devices[0].sync, 'differs');

    // The sequence finishes as it was written (its own end steps, with power), the old text.
    assert.ok(await until(() => !h.snap().sequence.running, 8000), 'the sequence never finished' + dumpLog(h));
    assert.ok(logged(h, /drill sequence done$/), 'the sequence did not run its original last step');
    for (const id of [a, b]) {
      const closes = mon.events.filter((e) => e.id === id && e.state === 'closed');
      assert.ok(closes.length >= 1 && closes[closes.length - 1].arm === true, `${id} was not closed by the sequence's own end step`);
    }
    // Armed afterwards: the change that is not sequences-only still waits for a DISARM.
    await h.stand.settleSync(4000);
    assert.equal(plant.arm, true, 'finishing the sequence disarmed the stand');
    assert.equal(h.snap().driver.devices[0].sync, 'differs');
    assert.equal((await h.stand.setArmed(false, 'operator')).ok, true);
    assert.ok(await until(() => h.snap().driver.devices[0].sync === 'in-sync', 6000), 'the held change never went in after the disarm' + dumpLog(h));
    assert.notEqual(h.stand.nodes[0].bundleHash, hashBefore);
    assert.deepEqual(plantProblems(plant, cfg, { mode: 'rest' }), []);
    assert.deepEqual(mon.violations, []);
  });

  // Was defect D4, now fixed: a sequences-only change that arrives while a sequence runs is deferred ("a sequence is running"). The retry
  // fires on the `sequence` end event, but syncBundle() reads node.frame.sequence, and the frame in hand is still the one
  // from before the sequence ended, so it defers AGAIN with nothing left to retry it: the change sits until the next
  // disarm. (Disarmed it is retried by applyFrame; armed, nothing is.)
  test(`drill 9d [${label}]: a sequences-only change deferred by a running sequence is taken when that sequence ends, even if the stand stays armed`,
    opts, async (t) => {
    const h = await startDrillStack(t, { stand: standName, sequences: drillSequences(profile, { endAt: 3 }) });
    await h.arm();
    assert.equal((await h.stand.sequencer.start('seq-drill-run', 'operator')).ok, true);
    assert.ok(await until(() => h.snap().sequence.running, 3000));
    const live = h.stand.configStore.get();
    live.autosequences.find((s) => s.id === 'seq-drill-run').steps.find((s) => s.action === 'log' && /done/.test(s.message)).message = 'drill sequence done v2';
    h.stand.configStore.emit('reload', live, ['autosequences']);
    await sleep(200);
    assert.equal(h.snap().driver.devices[0].sync, 'differs');
    assert.ok(await until(() => !h.snap().sequence.running, 6000));
    assert.equal(h.snap().armed, true);
    assert.ok(await until(() => h.snap().driver.devices[0].sync === 'in-sync', 4000),
      `the sequences-only change was never taken after the sequence ended (stand still armed): ${JSON.stringify(h.stand.nodes[0].deferred)}`);
  });
}
