/**
 * Fault drills 5-6: the controller process dies, and the plant link is lost
 * (docs/crio/fault-drills.md).
 *
 *   node --test server/crio/fault-drills-process.test.js
 *
 * Pass conditions are read from the simulated plant, as in the other drill files.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  SKIP_PYTHON, STANDS, startDrillStack, drillSequences, plantProblems, abortProblems, dumpLog, until, sleep,
} from './fault-drill-harness.js';

const POLICY = { afterMs: 600, then: 'safe', disarmAfterMs: 2200, ifSequenceRunning: 'finish', finishMaxMs: 30000 };
const opts = { skip: SKIP_PYTHON, timeout: 60000 };

for (const standName of Object.keys(STANDS)) {
  const label = standName.toUpperCase();

  test(`drill 5 [${label}]: controller killed hard while armed with valves energized -> plant de-energized, GC shows the node down and blanks readings, a restart comes up disarmed and does not resume`, opts, async (t) => {
    const h = await startDrillStack(t, { stand: standName, linkLoss: POLICY, sequences: drillSequences(STANDS[standName]) });
    const { plant, mon, cfg, profile } = h;
    await h.arm();
    await h.energizeHold();
    await h.startRegulators();
    const res = await h.stand.sequencer.start('seq-drill-long', 'operator');
    assert.equal(res.ok, true, res.error);
    assert.ok(await until(() => h.snap().sequence.running, 2000));
    assert.ok(await until(() => plant.driver.valveState.get(profile.runValves[1]) === 'open', 2000));
    assert.ok(mon.energizedNow().length > 0, 'nothing is energized in the plant before the kill');
    assert.ok(await until(() => Object.values(h.snap().sensors).some((s) => s.v !== null), 2000));

    // The controller process is killed with no chance to run anything.
    const killedAt = await h.killController();

    // The plant: the dead-man outcome. The ARM relay opens and every coil falls to its de-energized position.
    assert.ok(await until(() => !plant.arm, 1500), 'the plant kept the ARM relay closed after its controller died');
    assert.ok(performance.now() - killedAt < 2500);
    assert.deepEqual(plantProblems(plant, cfg, { mode: 'safe' }), []);
    assert.deepEqual(plantProblems(plant, cfg, { mode: 'rest' }), []);
    assert.equal(plant.client, null);
    assert.deepEqual(mon.violations, []);

    // GC: the node is down and its readings are blank, not frozen.
    assert.ok(await until(() => !h.link.ready, 3000), 'GC still thinks the node is connected');
    const snap = h.snap();
    assert.equal(snap.driver.devices[0].connected, false);
    assert.equal(snap.nodes[0].connected, false);
    const live = Object.entries(snap.sensors).filter(([, s]) => s.v !== null).map(([id]) => id);
    assert.deepEqual(live, [], `GC still shows readings for ${live.join(', ')}`);
    assert.ok(Object.values(snap.sensors).every((s) => s.daq === 'disconnected'), 'blank readings carry no reason');
    assert.equal(snap.sequence.running, false, 'GC still shows a sequence running on a dead node');
    assert.ok(h.stand.events.some((e) => /link lost/.test(e.message)));

    // A restarted controller comes up disarmed and safe, and does NOT resume the sequence or the regulators.
    const imagesBefore = mon.images.length;
    await h.restartController();
    assert.ok(await until(() => h.link.ready && h.snap().driver.devices[0].connected, 10000), 'GC never reconnected to the restarted controller' + dumpLog(h));
    assert.ok(await until(() => h.snap().driver.devices[0].sync === 'in-sync' && !h.stand.nodes[0].syncing, 8000), 'the restarted controller never took its configuration' + dumpLog(h));
    await sleep(1500);
    const after = h.snap();
    assert.equal(after.armed, false, 'the restarted controller is armed');
    assert.equal(after.abort.active, false);
    assert.equal(after.sequence.running, false, 'the restarted controller resumed the sequence');
    assert.equal(h.regsOff(), true, 'a regulator is on after the restart');
    assert.equal(plant.arm, false, 'the ARM relay closed by itself after the restart');
    assert.deepEqual(plantProblems(plant, cfg, { mode: 'safe' }), []);
    const sinceRestart = mon.images.slice(imagesBefore);
    assert.ok(sinceRestart.length > 0, 'the restarted controller never sent the plant an image');
    assert.ok(sinceRestart.every((i) => i.arm === false && i.energized.length === 0), 'the restarted controller energized something');
    assert.deepEqual(mon.violations, []);
    // GC's own view agrees with the plant: nothing is shown ARMED or open that is not.
    assert.ok(Object.values(after.sensors).some((s) => s.v !== null), 'readings did not come back');
    for (const v of cfg.valves) assert.equal(after.valves[v.id].state, plant.driver.valveState.get(v.id), `${v.id} as GC shows it`);
  });

  // GC used to keep the dead node's last ARMED flag and valve states on screen (finding D2, fixed in onDown): the
  // plant is de-energized, the screen said ARMED; it is the frozen-display failure onDown exists to prevent for sensors.
  test(`drill 5b [${label}]: with the node down GC does not keep showing ARMED`,
    opts, async (t) => {
    const h = await startDrillStack(t, { stand: standName, linkLoss: POLICY });
    await h.arm();
    await h.energizeHold();
    await h.killController();
    assert.ok(await until(() => !h.link.ready, 3000));
    assert.equal(h.snap().armed, false, 'GC still says the stand is ARMED with its controller dead');
    assert.ok(Object.values(h.snap().valves).every((v) => v.unknown === true), 'valves of a dead node are not marked unknown');
  });

  test(`drill 6a [${label}]: readings stop arriving from the plant (link up, no data) -> invalid with a reason, regulators stop, a gate on the missing reading fails into ABORT, the stand ends safe`, opts, async (t) => {
    const h = await startDrillStack(t, { stand: standName, linkLoss: POLICY, sequences: drillSequences(STANDS[standName]) });
    const { plant, mon, cfg, profile } = h;
    await h.arm();
    await h.energizeHold();
    await h.startRegulators();
    // Control run: with readings, the gated sequence passes its gate and completes (no ABORT).
    // (The regulators own their valves, so turn them off first: the sequence is not what this control is about.)
    await h.stand.safeAll('operator');
    await h.arm();
    assert.equal((await h.stand.sequencer.start('seq-drill-gate', 'operator')).ok, true);
    assert.ok(await until(() => !h.snap().sequence.running && h.stand.events.some((e) => /drill gate sequence done/.test(e.message)), 6000), 'the control run did not complete' + dumpLog(h));
    assert.equal(h.snap().abort.active, false, 'the control run aborted with readings present' + dumpLog(h));
    await h.energizeHold();
    await h.startRegulators();

    // The plant stops sending readings; the socket stays open and outputs still reach it.
    plant.tick = () => {};
    const cutAt = performance.now();
    assert.equal((await h.stand.sequencer.start('seq-drill-gate', 'operator')).ok, true);
    // Within about a second the controller calls every reading invalid, with the reason.
    assert.ok(await until(() => h.snap().sensors[profile.tankSensor].v === null, 3000), 'GC still shows a reading with the plant silent');
    assert.ok(performance.now() - cutAt < 3000);
    assert.match(h.snap().sensors[profile.tankSensor].daq, /no data from the plant/);
    // A regulator cannot regulate blind: it is off, its valve closed in the plant, and it does not reopen.
    assert.ok(await until(() => h.regsOff(), 2000), 'a regulator is still on with no reading' + dumpLog(h));
    assert.ok(await until(() => profile.regValves.every((id) => plant.driver.valveState.get(id) === 'closed'), 1000));
    const regsOffAt = performance.now();
    await sleep(400);
    assert.deepEqual(mon.movesAfter(regsOffAt, profile.regValves).filter((m) => m.state === 'open'), [], 'a regulator valve reopened with no reading');
    assert.ok(h.stand.events.some((e) => /lost its reading/.test(e.message)), 'the regulator did not say why it stopped');
    // The gate in the sequence needs a reading that is not there: it never passes, and times out into ABORT.
    assert.ok(await until(() => h.snap().abort.active, 6000), 'the gate on a missing reading never failed into ABORT' + dumpLog(h));
    assert.ok(h.stand.events.some((e) => /GATE FAIL/.test(e.message) && /no data/.test(e.message)), 'the gate did not say it had no data');
    // The abort sequence runs (outputs still reach the plant) and leaves the valves where it says.
    assert.ok(await until(() => h.stand.events.some((e) => /SEQUENCE COMPLETE: ABORT/.test(e.message)), 9000), 'the abort sequence never completed');
    await sleep(300);
    assert.deepEqual(abortProblems(plant, cfg, 'named'), []);
    assert.equal(h.regsOff(), true);
    // Clearing the abort disarms and de-energizes.
    const cleared = await h.stand.clearAbort('operator');
    assert.equal(cleared.ok, true, cleared.error);
    assert.ok(await until(() => !plant.arm, 1500));
    assert.deepEqual(plantProblems(plant, cfg, { mode: 'rest' }), []);
    assert.deepEqual(mon.violations, []);
  });

  test(`drill 6b [${label}]: the controller's plant link is cut -> readings invalid ("plant link down"), regulators stop, the gate aborts, nothing is left energized`, opts, async (t) => {
    const h = await startDrillStack(t, { stand: standName, linkLoss: POLICY, sequences: drillSequences(STANDS[standName]) });
    const { plant, mon, cfg, profile } = h;
    await h.arm();
    await h.energizeHold();
    await h.startRegulators();
    assert.equal((await h.stand.sequencer.start('seq-drill-gate', 'operator')).ok, true);
    assert.ok(await until(() => h.snap().sequence.running, 1000));

    h.cutPlantLink();
    // The plant opens its ARM relay by itself: nothing is energized, whatever the controller does next.
    assert.ok(await until(() => !plant.arm, 1000), 'the plant kept power on after losing its controller');
    assert.deepEqual(plantProblems(plant, cfg, { mode: 'safe' }), []);
    // The controller: no readings, with the reason; regulators off.
    assert.ok(await until(() => h.snap().sensors[profile.tankSensor].v === null, 3000), 'GC still shows a reading');
    assert.match(h.snap().sensors[profile.tankSensor].daq, /plant link down|no data from the plant/);
    assert.ok(await until(() => h.regsOff(), 3000), 'a regulator is still on with the plant link down' + dumpLog(h));
    // The gated step (or the sequence's own aborting gate) cannot pass without a reading: ABORT.
    assert.ok(await until(() => h.snap().abort.active, 6000), 'the stand never aborted on the missing reading' + dumpLog(h));
    assert.equal(plant.arm, false);
    assert.deepEqual(plantProblems(plant, cfg, { mode: 'safe' }), []);
    assert.deepEqual(mon.violations, []);
  });
}
