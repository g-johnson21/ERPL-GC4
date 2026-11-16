/**
 * Fault drills 1-4: the GC link (docs/crio/fault-drills.md).
 *
 *   node --test server/crio/fault-drills-link.test.js
 *
 * The pass condition of every drill is what the SIMULATED PLANT did, read from the plant
 * server's own state and its PlantMonitor, not what GC or the controller reported.
 * Link-loss timings are shortened in a COPY of the stand config (afterMs 600,
 * disarmAfterMs 2200) so a drill takes seconds; the policy code that runs is the same.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  SKIP_PYTHON, STANDS, startDrillStack, drillSequences, plantProblems, dumpLog, until, sleep,
} from './fault-drill-harness.js';

const AFTER = 600;
const DISARM = 2200;
const POLICY = { afterMs: AFTER, then: 'safe', disarmAfterMs: DISARM, ifSequenceRunning: 'finish', finishMaxMs: 30000 };
const opts = { skip: SKIP_PYTHON, timeout: 60000 };

/** The controller's own log line with this text reached GC. */
const logged = (h, re) => h.stand.events.some((e) => re.test(e.message));
/** Index of the first event matching, or -1. */
const at = (h, re) => h.stand.events.findIndex((e) => re.test(e.message));

for (const standName of Object.keys(STANDS)) {
  const label = standName.toUpperCase();

  test(`drill 1 [${label}]: GC link lost while armed and idle -> regulators stop at afterMs, SAFE ALL + DISARM at disarmAfterMs, a reconnect re-arms nothing`, opts, async (t) => {
    const h = await startDrillStack(t, { stand: standName, linkLoss: POLICY });
    const { plant, mon, cfg, profile } = h;
    await h.arm();
    const held = await h.energizeHold();
    await h.startRegulators();
    assert.ok(mon.energizedNow().length >= held.length, 'the hold valves are not energized in the plant before the drill');

    // The cable is pulled: the socket stays open, GC's heartbeat stops.
    h.cutHeartbeat();
    const lastHb = h.hb.lastSentAt;

    // Regulators stop at afterMs of silence, not before, and not much later.
    assert.ok(await until(() => h.regsOff(), AFTER + 2000), 'the regulators never stopped' + dumpLog(h));
    const regsOffAt = performance.now();
    assert.ok(regsOffAt - lastHb >= AFTER - 80, `regulators stopped ${Math.round(regsOffAt - lastHb)} ms after the last heartbeat, before afterMs=${AFTER}`);
    assert.ok(regsOffAt - lastHb <= AFTER + 900, `regulators took ${Math.round(regsOffAt - lastHb)} ms to stop (afterMs=${AFTER})`);
    // In the plant: the regulator valves are closed and stay closed, from here on.
    assert.ok(await until(() => profile.regValves.every((id) => plant.driver.valveState.get(id) === 'closed'), 500), 'regulator valves not closed in the plant');
    const quietFrom = performance.now();
    // Armed, valves still held energized between afterMs and disarmAfterMs: nothing is safed early.
    await sleep(300);
    assert.equal(plant.arm, true, 'the stand was disarmed before disarmAfterMs');
    assert.ok(profile.hold.every((id) => mon.energizedNow().includes(id)), 'held valves dropped before disarmAfterMs');

    // SAFE ALL and DISARM at disarmAfterMs.
    assert.ok(await until(() => !plant.arm, DISARM + 2000), 'the stand was never disarmed' + dumpLog(h));
    const disarmedAt = performance.now();
    assert.ok(disarmedAt - lastHb >= DISARM - 80, `disarmed ${Math.round(disarmedAt - lastHb)} ms after the last heartbeat, before disarmAfterMs=${DISARM}`);
    assert.ok(disarmedAt - lastHb <= DISARM + 900, `disarm took ${Math.round(disarmedAt - lastHb)} ms (disarmAfterMs=${DISARM})`);
    assert.deepEqual(plantProblems(plant, cfg, { mode: 'safe' }), []);
    assert.deepEqual(plantProblems(plant, cfg, { mode: 'rest' }), []);
    assert.deepEqual(mon.movesAfter(quietFrom, profile.regValves).filter((m) => m.state === 'open'), [], 'a regulator valve opened after the regulators stopped');
    assert.ok(logged(h, /GC LINK LOST/), 'the controller never said it lost GC');

    // GC comes back: nothing re-arms, re-enables or re-opens.
    h.resumeHeartbeat();
    assert.ok(await until(() => logged(h, /GC link restored/), 3000), 'link restored never logged');
    await sleep(700);
    assert.equal(h.snap().armed, false);
    assert.equal(plant.arm, false);
    assert.equal(h.regsOff(), true);
    assert.deepEqual(plantProblems(plant, cfg, { mode: 'safe' }), []);

    // And again over a brand new connection (GC's link redials after the socket dies).
    const before = h.snap().driver.devices[0].connected;
    assert.equal(before, true);
    h.link.socket.destroy();
    assert.ok(await until(() => h.link.ready && h.snap().driver.devices[0].connected, 5000), 'GC did not reconnect');
    await sleep(700);
    assert.equal(h.snap().armed, false, 'a reconnect armed the stand');
    assert.equal(plant.arm, false);
    assert.equal(h.regsOff(), true);
    assert.deepEqual(plantProblems(plant, cfg, { mode: 'safe' }), []);
    assert.deepEqual(mon.violations, [], 'a coil was energized with the ARM relay open');
  });

  test(`drill 2a [${label}]: GC link lost during a running timeline sequence (finish policy) -> it finishes, then SAFE ALL + DISARM`, opts, async (t) => {
    const h = await startDrillStack(t, { stand: standName, linkLoss: POLICY, sequences: drillSequences(STANDS[standName], { endAt: 5 }) });
    const { plant, mon, cfg, profile } = h;
    await h.arm();
    const res = await h.stand.sequencer.start('seq-drill-run', 'operator');
    assert.equal(res.ok, true, res.error);
    assert.ok(await until(() => h.snap().sequence.running, 2000));
    // The regulators are started by the sequence at 0.6 s; wait for the plant to see it.
    assert.ok(await until(() => profile.regs.every((id) => h.snap().controllers[id]?.enabled), 3000), 'the sequence never started its regulators');
    const [a, b] = profile.runValves;
    assert.ok(await until(() => plant.driver.valveState.get(b) === 'open', 2000));

    h.cutHeartbeat();
    const lastHb = h.hb.lastSentAt;
    // Past afterMs AND past disarmAfterMs the sequence is still running, the stand still armed:
    // `finish` means finish; the sequence's own regulators keep running.
    await sleep(DISARM + 400 - (performance.now() - lastHb) + 100);
    if (performance.now() - lastHb < 4400) {
      assert.equal(h.snap().sequence.running, true, 'the sequence was stopped by the link loss');
      assert.equal(plant.arm, true, 'the stand was disarmed while the sequence was still running');
    }
    // It ends by itself (5 s in), and only then does the stand go safe and disarmed.
    assert.ok(await until(() => !h.snap().sequence.running, 6000), 'the sequence never finished' + dumpLog(h));
    assert.ok(await until(() => !plant.arm, 4000), 'the stand was not disarmed after the sequence ended' + dumpLog(h));
    assert.deepEqual(plantProblems(plant, cfg, { mode: 'safe' }), []);
    assert.deepEqual(plantProblems(plant, cfg, { mode: 'rest' }), []);
    // The sequence's own closing steps ran WITH power (the plant saw them while the relay was closed): it finished, it was not cut off.
    for (const id of [a, b]) {
      const closes = mon.events.filter((e) => e.id === id && e.state === 'closed');
      assert.ok(closes.length >= 1 && closes[closes.length - 1].arm === true, `${id} was not closed by the sequence's own end step`);
    }
    // Order of events: sequence complete, then the disarm.
    assert.ok(await until(() => at(h, /driving the stand safe and disarming/) >= 0, 1500), 'the link-loss disarm was never logged');
    const done = at(h, /SEQUENCE COMPLETE/);
    const disarm = at(h, /driving the stand safe and disarming/);
    assert.ok(done >= 0 && disarm > done, `expected SEQUENCE COMPLETE (${done}) before the link-loss disarm (${disarm})`);
    assert.deepEqual(mon.violations, []);
  });

  // Was defect D1 (docs/crio/fault-drills.md), now fixed: PROTOCOL 6.3 says that with `finish` the regulators a sequence started
  // "through enable() or a bangbang step" keep regulating. Only the script path (`bb.enable()`) records the block in
  // run.enabled_blocks; a timeline `bangbang` step with enabled:true does not, so the link watchdog stops it at afterMs.
  test(`drill 2c [${label}]: link lost during a timeline sequence -> the regulators ITS bangbang steps started keep regulating until it ends (PROTOCOL 6.3)`,
    opts, async (t) => {
    const h = await startDrillStack(t, { stand: standName, linkLoss: POLICY, sequences: drillSequences(STANDS[standName], { endAt: 6 }) });
    const { profile } = h;
    await h.arm();
    assert.equal((await h.stand.sequencer.start('seq-drill-run', 'operator')).ok, true);
    assert.ok(await until(() => profile.regs.every((id) => h.snap().controllers[id]?.enabled), 3000), 'the sequence never started its regulators');
    h.cutHeartbeat();
    await sleep(AFTER + 700);
    assert.equal(h.snap().sequence.running, true);
    assert.equal(h.snap().controllers[profile.regs[0]].enabled, true, "the link watchdog stopped a regulator the running sequence started");
  });

  test(`drill 2b [${label}]: GC link lost during a sequence that cannot finish -> finishMaxMs stops it, then SAFE ALL + DISARM`, opts, async (t) => {
    const FINISH_MAX = 2500;
    const h = await startDrillStack(t, {
      stand: standName, linkLoss: { ...POLICY, finishMaxMs: FINISH_MAX }, sequences: drillSequences(STANDS[standName]),
    });
    const { plant, mon, cfg, profile } = h;
    await h.arm();
    const res = await h.stand.sequencer.start('seq-drill-long', 'operator');
    assert.equal(res.ok, true, res.error);
    assert.ok(await until(() => profile.regs.every((id) => h.snap().controllers[id]?.enabled), 3000));
    assert.ok(await until(() => plant.driver.valveState.get(profile.runValves[1]) === 'open', 2000));

    h.cutHeartbeat();
    const lastHb = h.hb.lastSentAt;
    // Still running at disarmAfterMs: the stand is NOT driven safe while a sequence may finish.
    await sleep(DISARM + 100 - (performance.now() - lastHb));
    assert.equal(h.snap().sequence.running, true, 'stopped before finishMaxMs');
    assert.equal(plant.arm, true, 'disarmed before finishMaxMs while the sequence was running');
    // finishMaxMs after the loss was DECLARED (afterMs of silence), the sequence is stopped and the stand made safe.
    assert.ok(await until(() => !plant.arm, AFTER + FINISH_MAX + 2500), 'finishMaxMs did not make the stand safe' + dumpLog(h));
    const safeAt = performance.now();
    assert.ok(safeAt - lastHb >= AFTER + FINISH_MAX - 100, `made safe ${Math.round(safeAt - lastHb)} ms after the last heartbeat, before afterMs+finishMaxMs`);
    assert.ok(safeAt - lastHb <= AFTER + FINISH_MAX + 1200, `made safe only ${Math.round(safeAt - lastHb)} ms after the last heartbeat`);
    assert.ok(await until(() => !h.snap().sequence.running, 1000), 'the sequence is still running');
    assert.equal(h.regsOff(), true);
    assert.deepEqual(plantProblems(plant, cfg, { mode: 'safe' }), []);
    assert.ok(logged(h, /did not finish within/), 'no finishMaxMs line in the log');
    assert.deepEqual(mon.violations, []);
  });

  test(`drill 3 [${label}]: GC process killed hard mid-sequence -> the controller finishes and safes the stand by itself`, opts, async (t) => {
    const h = await startDrillStack(t, { stand: standName, linkLoss: POLICY, sequences: drillSequences(STANDS[standName], { endAt: 5 }) });
    const { plant, mon, cfg, profile } = h;
    await h.arm();
    const res = await h.stand.sequencer.start('seq-drill-run', 'operator');
    assert.equal(res.ok, true, res.error);
    assert.ok(await until(() => profile.regs.every((id) => h.snap().controllers[id]?.enabled), 3000));
    assert.ok(await until(() => plant.driver.valveState.get(profile.runValves[1]) === 'open', 2000));

    // GC dies: no SAFE ALL, no DISARM, no shutdown(). From here only the controller acts.
    h.killGcHard();
    assert.equal(h.stand.shutDown, undefined, 'the shutdown path ran');
    const killedAt = performance.now();

    // The sequence is allowed to finish, with the stand still armed through disarmAfterMs.
    await sleep(DISARM + 300);
    assert.equal(plant.arm, true, 'the controller disarmed mid-sequence');
    assert.ok(await until(() => !plant.arm, 8000), 'the controller never made the stand safe by itself');
    assert.ok(performance.now() - killedAt >= 3000, 'disarmed before the sequence could end');
    assert.deepEqual(plantProblems(plant, cfg, { mode: 'safe' }), []);
    assert.deepEqual(plantProblems(plant, cfg, { mode: 'rest' }), []);
    const [a, b] = profile.runValves;
    for (const id of [a, b]) {
      const closes = mon.events.filter((e) => e.id === id && e.state === 'closed');
      assert.ok(closes.length >= 1 && closes[closes.length - 1].arm === true, `${id} was not closed by the sequence's own end step`);
    }
    assert.deepEqual(mon.violations, []);
  });

  test(`drill 4 [${label}]: GC shut down cleanly while armed -> SAFE ALL and DISARM reach the plant before the link closes`, opts, async (t) => {
    const h = await startDrillStack(t, { stand: standName, linkLoss: POLICY });
    const { plant, mon, cfg, profile } = h;
    await h.arm();
    await h.energizeHold();
    await h.startRegulators();
    assert.ok(mon.energizedNow().length > 0);

    const startedAt = performance.now();
    await h.stand.shutdown();
    const done = performance.now();
    // By the time shutdown() returns, the plant is safe and disarmed. The link-loss timers (2.2 s) cannot be the reason.
    assert.ok(await until(() => !plant.arm, 600), 'the plant was still armed after shutdown() returned' + dumpLog(h));
    assert.deepEqual(plantProblems(plant, cfg, { mode: 'safe' }), []);
    const firstDisarm = mon.images.find((i) => i.t >= startedAt && i.arm === false);
    assert.ok(firstDisarm, 'the plant never received an image with the ARM relay open');
    assert.ok(firstDisarm.t - startedAt < 500, `the disarm took ${Math.round(firstDisarm.t - startedAt)} ms: as long as a link-loss timeout?`);
    assert.ok(done - startedAt < 1500);
    // The requests were sent and acknowledged by the controller as SHUTDOWN, over the open link, not seen later as a link loss.
    const safe = h.stand.events.find((e) => /ALL ACTUATORS -> SAFE STATE/.test(e.message));
    assert.match(safe?.source ?? '', /^shutdown@/, 'SAFE ALL was not logged as shutdown' + dumpLog(h));
    // The controller's own record of the disarm reaches GC before the link closes.
    const disarm = h.stand.events.find((e) => /STAND DISARMED/.test(e.message));
    assert.match(disarm?.source ?? '', /^shutdown@/, 'DISARM was not logged as shutdown' + dumpLog(h));
    assert.deepEqual(mon.violations, []);
  });
}
