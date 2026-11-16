# Fault drills in simulation (MIGRATION_PLAN 5.4 rehearsal)

These are the fault drills the migration plan schedules for the real stand (Phase 5.4), run against the
real controller (`crio/controller/`, started as `--driver=crio-sim` starts it), the real plant server
(the JS physics models) and the real `RemoteStandController` and link. The pass condition of every drill
is about the **simulated plant**: what its valves and ARM relay ended up doing, sampled by a monitor inside
the plant server, not what GC or the controller report.

**A simulated pass is not a hardware pass.** Read "What the simulation cannot show" before quoting any
result in a safety review. Phase 5.4 on the real stand is still required in full.

## Running them

```
node --test server/crio/fault-drills-*.test.js server/crio/plant-deadman.test.js
```

| File | Drills | Wall time (alone) |
|---|---|---|
| `fault-drills-link.test.js` | 1, 2a-2c, 3, 4 | ~45 s |
| `fault-drills-process.test.js` | 5, 5b, 6a, 6b | ~30 s |
| `fault-drills-abort-draco.test.js` | 7a-7d, 8 (Draco) | ~65 s |
| `fault-drills-abort-moe.test.js` | 7a-7d, 8 (MOE) | ~55 s |
| `fault-drills-rapid.test.js` | 9a-9d | ~55 s |
| `plant-deadman.test.js` | the plant's dead-man outcome, no Python needed | <1 s |

The files run in parallel under `npm test` (about 70 s together). Shared code: `fault-drill-harness.js`
(the stack, the plant monitor, failure injections) and `fault-drill-cases.js` (drills 7 and 8). Python 3.8+
is required; without it the drills skip, like `e2e.test.js`.

Every drill uses a COPY of the stand config in a temp directory (nothing under `config/`, `data/` or
`scripts/` is touched) with `safety.linkLoss` shortened to `afterMs 600`, `disarmAfterMs 2200`
(`finishMaxMs` 30000, or 2500 in drill 2b) and, where needed, a few short timeline sequences added
(`seq-drill-run` 5 s, `seq-drill-gate`, `seq-drill-long` 300 s). The hot fire, abort sequence, regulators
and abort thresholds are the shipped ones. No StandScript files are loaded (no example trips or rules): the
drills exercise the JSON stand configuration.

### What the plant monitor checks

- every `setValve` the plant applied, with the ARM relay state at that moment;
- every output image the controller sent, flagged if it asked for an energized coil with the relay open;
- the coils of every valve every 4 ms, flagged if one was energized while the relay was open.

Any flag is a violation and every drill ends by asserting there were none.

### Definitions of "safe"

| Situation | Safe means |
|---|---|
| After link loss (default policy) | every regulator off at `afterMs`; at `disarmAfterMs` (or when a running sequence has ended, or `finishMaxMs` has stopped it) every valve at its `safeState`, the ARM relay open, no coil energized. |
| After an ABORT, still armed | every valve the abort sequence names at the state of its last step on that valve; regulators off; no valve the abort sequence does not name energized after the abort was acknowledged. |
| After the abort is cleared | ARM relay open, every valve at its de-energized position (which is also its `safeState`), no coil energized. |
| After the controller dies | as after a clear: relay open, de-energized. |

## The drills

Results are for the repository state at the time of writing; both stands (Draco `config/stand.json`, MOE
`config/moe.json`) unless noted. "Defect" entries are described in the next section.

| # | Drill | What it does | Expected outcome | Result |
|---|---|---|---|---|
| 1 | GC link lost, armed, idle | Regulators on, valves energized; GC's heartbeat is cut with the socket left open (an unplugged cable). Then GC's heartbeat resumes; then GC's socket is destroyed and GC redials. | Regulators stop at `afterMs` of silence; stand stays armed in between; SAFE ALL and DISARM at `disarmAfterMs`; plant safe, relay open; neither reconnect arms or re-enables anything. | pass |
| 2a | Link lost during a running timeline sequence (`finish`) | A 5 s sequence is running when the heartbeat is cut; `disarmAfterMs` passes mid-sequence. | Sequence is not stopped and the stand is not disarmed while it runs; it runs its own closing steps with power; then SAFE ALL and DISARM. | pass |
| 2b | Link lost during a sequence that cannot finish | A 300 s sequence is running; `finishMaxMs` 2500. | At `afterMs + finishMaxMs` the sequence is stopped, the stand is made safe and disarmed. | pass |
| 2c | Regulators a timeline sequence started keep running under `finish` (PROTOCOL 6.3) | The sequence enables both regulators with `bangbang` steps; the heartbeat is cut. | Regulators keep regulating until the sequence ends. | pass (was defect D1, fixed) |
| 3 | GC process killed hard mid-sequence | The link is closed and the `RemoteStandController` stopped without `shutdown()`, mid-sequence. | Same as 2a, with nothing but the controller acting. | pass |
| 4 | GC shut down cleanly while armed | `shutdown()` with regulators on and valves energized. | SAFE ALL and DISARM (sourced `shutdown@...`) reach the plant within 0.5 s, long before any link-loss timer could, and the controller's "STAND DISARMED" line reaches GC's log before the link closes. | pass |
| 5 | Controller killed hard, armed, valves energized, sequence running | The controller process is killed; the plant's reaction is observed; GC's view; a new controller is started on the same port. | Plant: relay open, every coil de-energized, nothing energized at any sampled instant. GC: node down, every reading blank with reason `disconnected`, no sequence shown running. The restarted controller is disarmed, regulators off, sequence not resumed, sends only de-energized images, and GC's valve states equal the plant's. | pass (needed fix **D0**, now in `plant-server.js`) |
| 5b | GC does not keep showing ARMED with its controller dead | As 5, only GC's `armed` is asserted. | `armed` false (or unknown) once the node is down. | pass (was finding D2, fixed) |
| 6a | Plant stops sending readings (socket up) | The plant server stops its readings stream while a regulator runs and the gate sequence starts. | Readings invalid with `no data from the plant for N s`; regulators stop ("lost its reading") and do not reopen; a gate on the missing reading never passes and its `onFail: abort` aborts (SCRIPTING: a dead sensor never satisfies a comparison); the abort sequence runs and its valves end where it says; clearing disarms and de-energizes. A control run with readings present passes the same gate with no abort. | pass |
| 6b | Controller's plant link cut at the plant | The plant closes the controller's socket. | Plant opens its relay by itself; controller reports `plant link down`; regulators off; the gate aborts; nothing energized. | pass (see the PlantIO limitation below) |
| 7a-c | ABORT before ignition / during the burn / during shutdown and purge | Hot fire started with both regulators on; ABORT at hot-fire t = 0.25 / 4.5 / 8.6 s (Draco) or 0.3 / 6 / 15.9 s (MOE), taken from the sequence's own step times; the abort sequence runs to its end; the abort is cleared. | The hot fire is replaced by the abort sequence and runs no further step; regulators off; the abort sequence's valves where it leaves them; no energizing move of a valve it does not name; after the clear the stand is disarmed and de-energized. | pass |
| 7d | After an ABORT, every valve is at its `abortState` | Every valve is first moved away from its `abortState` (the worst a hand-operated stand can be in), then ABORT. | Every valve at its `abortState` while armed. | pass (was defect D3, fixed) |
| 8 | Abort threshold tripped by the physics | With `bb-ox` off, the LOX tank is driven by hand: Draco, vent closed and `SV-LOXBB` held open; MOE, GN2 bus filled from the ground (about 25 s) and `LOX-PRESS` held open. `bb-fuel` is running. | At `abortAbove` (1200 Draco, 910 MOE) a stand-wide ABORT latches naming the sensor; the running regulator stops; the abort sequence vents the tank; the tank falls below 90 % of the threshold; the abort stays latched; clearing disarms and de-energizes. | pass |
| 9a | ARM, DISARM, valve commands and SAFE ALL interleaved quickly | 3 rounds of 70 seeded random operations, issued without waiting for replies, at 0 to 40 ms gaps. | No coil energized with the relay open at any sampled instant, no such image; GC's valve and ARM view equals the plant's afterwards; a final DISARM leaves everything de-energized. | pass |
| 9b | A sequence start racing ABORT | Hot fire start and ABORT in both orders at 0, 10 and 40 ms gaps (five orderings per stand). | The ABORT always wins: a start sent after it is refused ("ABORT"), no hot-fire step is logged after the ABORT line, no operator valve command is applied after it, no energizing plant move for a valve the abort sequence does not name. | pass |
| 9c | Configuration sync arriving mid-sequence | A sequences-only reload and then a regulator-setpoint reload while a sequence runs, armed. | The sequence is untouched (still armed, regulators on, original steps, original closing steps with power); the controller keeps its old bundle; the change that needs a disarm waits for the disarm and then goes in. | pass |
| 9d | A sequences-only change deferred by a running sequence is taken when it ends | A sequences-only reload mid-sequence; the stand stays armed. | The change is taken when the sequence ends (it is allowed while armed). | pass (was defect D4, fixed) |
| - | Plant model: dead controller | `plant-deadman.test.js`: a socket client stands in for the controller. | Relay opens, coils de-energized, a new controller finds it so. | pass |

38 drill tests (19 per stand) plus the 2 plant tests; none is marked `todo`.

## Findings

Nothing here was worked around in a test: each drill asserts the correct behaviour. D0 to D4 were found
by these drills and are all fixed; each fix is covered by the drill that found it.

### D0 - FIXED: a dead controller left the plant's ARM relay closed

`plant-server.js` drove every valve to its `safeState` when the controller's socket closed, but left
`this.arm` true, so the coils fell to rest only because every `safeState` equals the de-energized state in
the shipped configs. It now opens the relay too. `plant-deadman.test.js` fails without the change.

### D1 - FIXED: regulators a timeline sequence starts were stopped by link loss under `finish` (drill 2c)

PROTOCOL 6.3 says the regulators a sequence starts "through `enable()` or a `bangbang` step" keep
regulating under `finish`. Only the script path recorded them in `run.enabled_blocks`. Fix:
`Engine.bangbang_step` (`crio/controller/script/engine.py`) now adds a block a timeline step enabled to
`run.enabled_blocks`.

### D2 - FIXED: GC kept showing ARMED, and the last valve states, for a dead node (drill 5b)

`RemoteStandController.onDown` now clears the node's armed flag and recomputes the stand's armed state
from the nodes (an ABORT the node had latched stays shown: clearing it needs the node back). The snapshot
marks every valve of a down node `unknown: true`; its `state` is kept as the last reported one. The pages
had no unknown valve state, so the P&ID draws such a valve faded and labelled `?`
(`bus.valveUnknown`, `page-pid.js`, `pid.css`) and the valve hover card says UNKNOWN with the last reported
state. Other pages are unchanged; the legacy drivers never set the flag.

### D3 - FIXED: ABORT did not apply `abortState` to valves the abort sequence does not name (drill 7d)

`Stand.abort` applied abort states only when the abort sequence could not start, so with a sequence in
place a valve it did not name stayed where the operator left it (Draco: `SV-LOX-FILL`, `SV-GOX-PURGE` open,
`SV-MBV` closed; MOE: `GN2-BB-PRESS` open, the vents closed, QD controls energized). Now `Engine.on_abort`
drives every un-named valve to its `abortState` before the sequence's first step
(`Stand.apply_abort_states(..., skip=named)`); named valves follow the sequence. What "names" means is in
`Engine.abort_named_valves` and SCRIPTING 11: from the checked program only, and an unresolvable program
names nothing. Unit tests: `crio/tests/test_abort_named.py`. Draco's abort sequence still closes
`SV-FPURGE` and `SV-LOXPURGE` at 5.3 s although their `abortState` is open; that is the sequence's own
choice and the drills treat its last step as the intended end state.

### D4 - FIXED: a deferred sequences-only change was not retried after the sequence ended, while armed (drill 9d)

Cause: the retry was driven by the `sequence` end event, which arrives before the telemetry frame that
clears `frame.sequence`; `syncBundle` read the old frame, deferred again with the same reason, and nothing
retried while armed. Fix: `applyFrame` retries a change deferred for "a sequence is running" or "in ABORT"
on the first frame that shows the node idle (`remote-stand.js`), so the sync chip no longer claims a
sequence is running.

### Minor - FIXED: the "STAND DISARMED" line on a clean shutdown

`shutdown()` waits up to 300 ms, after the disarm is acknowledged, for the controller's "STAND DISARMED"
log line before closing the link (drill 4 checks it).

### Open items for the team (not defects, deliberately left alone)

- **With all readings lost nothing aborts.** With no readings at all (6a) regulators stop and sequence gates fail, but nothing aborts
  by itself, and `abortAbove` cannot trip without a reading. A stand that loses every sensor while armed
  stays armed with whatever valves are open. Whether sensor loss while armed should be a policy
  (`linkLoss`-style) is a design question.
- **GC link closed versus silent.** A closed GC socket (drill 3) is treated by the controller as silence
  that has already lasted `afterMs`: regulators stop at once, and the disarm deadline is
  `disarmAfterMs - afterMs` after the close. Silence with the socket open (drill 1) takes the full times.
- **MOE hot fire gate.** `LOX-ENGINE-PT > 5` passes on an unpressurized stand in the simulation because
  the transducer reads ambient (about 14.7 psia). If the real transducer is gauge, 5 psi is a real
  check; if it is absolute, it can never fail. The MOE hot fire therefore runs its full 16.1 s in the
  simulation with the main valves never physically opening (they are spring-return on an unpressurized
  actuator bus), which is what drill 7 on MOE exercises: the stand's sequencing and abort path, not a burn.
- **PlantIO does not reconnect.** After the plant socket drops (drill 6b) the controller's writer thread exits and it can drive nothing further until restarted. Simulation only: a cRIO has no such link.

## What the simulation cannot show

- **The real dead-man relay.** The plant opens its ARM relay the instant the controller's TCP socket
  closes. The real stand has a missing-pulse watchdog relay with its own timing, driven by the scan; its
  delay, its pulse requirements and what the output modules do on their own if the program dies are
  Phase 0 / Phase 4 measurements. A **hung** controller (process alive, scan stuck) is not represented at
  all: `PlantIO` resends the last output image from a thread of its own, independent of the scan, so the
  plant never sees a hang. The real toggle must be driven by the scan thread itself.
- **Real relay drop-out and valve stroke times.** Coils de-energize and valves move within one plant tick
  (10 ms); a real relay, solenoid and actuator take tens to hundreds of milliseconds, and a pneumatic valve
  on a collapsing bus takes seconds. "No coil energized while the relay was open" is checked at 4 ms
  resolution on an ideal relay.
- **A real power cut** (cRIO, 24 V valve bus, the GC laptop), brown-outs, a stuck or welded relay contact, a
  coil that does not release, a failed output module. `sim.feedback` can force a coil-current reading but
  these drills do not use it.
- **The e-stop and the hardwired signals.** No e-stop, ARM key switch or interlock wiring exists in the
  simulation (Phase 5.4 lists the e-stop; ARCHITECTURE 6 layer C).
- **Real networks.** Link loss here is a stopped heartbeat or a closed socket on loopback. There is no
  packet loss, half-open connection, jitter, TCP retransmission stall or switch failover. The "cable
  pulled" drill cuts only GC's heartbeat.
- **A second node.** One node only (7.8 repeats the drills with two).
- **Pressurized hardware.** The physics are the lumped-parameter simulators ("plausible, do not size
  hardware from it"); relief valves, burst disks, boil-off and flow are models.
- **The plant link as a failure mode.** Drill 6b exercises a socket between the controller and the
  simulator, which has no counterpart on a cRIO (the modules are in the chassis). After it drops,
  `PlantIO` never reconnects and its writer thread exits, so that controller can drive nothing further
  until restarted; the real equivalent is an I/O module fault (`daqmx.py` marks channels invalid).
- **Timing assertions are against a loaded laptop.** Link-loss times are asserted to a few hundred
  milliseconds around `afterMs`, `disarmAfterMs` and `finishMaxMs`; scan timing on a cRIO under real-time
  scheduling is a different thing to measure.
