# cRIO migration plan

Status: **proposed**, branch `crio-migration`.

How to get from the cDAQ + PANDA stand to the design in
[ARCHITECTURE.md](ARCHITECTURE.md). Phases 1 to 3 need no hardware and can start
now. Phase 0 needs the cRIO in hand and can run alongside them.

## How the branch is used

- `crio-migration` is a long-lived integration branch. Each phase lands as one
  or more pull requests into it.
- `main` keeps receiving test-day fixes for the current stand. Merge `main`
  into `crio-migration` regularly so the two do not drift.
- **The legacy drivers keep working on this branch until Phase 6.** At any
  commit, `npm run stand` still runs the stand as it is wired today, and
  `npm test` passes. New code is added beside the old, not in place of it.
- Before cutover, tag `main` as `pre-crio` so the cDAQ + PANDA software can
  always be recovered.

The working tree had uncommitted changes when the branch was created (MOE
wiring and the channel editor). They were carried over untouched and are not
part of the migration commits.

## Phase 0 — Hardware bring-up and de-risking

Needs the cRIO. Everything here is a measurement or a purchase decision, and
several of them can change the design, so do them first.

| # | Task | Why |
|---|---|---|
| 0.1 | Record the exact controller model and slot count. **Done: cRIO-9047** (DAQmx device `cRIO1`). Modules, by enumeration: slot 1 NI 9476, slot 2 NI 9205 (DSUB), slot 3 NI 9208, slot 4 NI 9208, slot 5 NI 9211, slot 6 NI 9211, slot 7 NI 9237 (DSUB). **Still a team decision:** which 9208 is the general one and which the fast bang-bang one, and which 9211 is which; `config/hardware-crio.example.json` carries a placeholder order | Seven modules (NI 9476, 9205, 9208 x2, 9211 x2, 9237) need an 8-slot chassis (ARCHITECTURE §3.1) |
| 0.2 | Install the NI Linux RT image and NI-DAQmx; get SSH access; set all slots to Real-Time (NI-DAQmx) mode. **Done:** NI Linux RT 11.6, NI-DAQmx C runtime 26.5, SSH as `admin`; the modules enumerate as DAQmx devices | Baseline |
| 0.3 | Record the Python version on the image and confirm DAQmx is usable from it. **Done: Python 3.12.13 at `/usr/bin/python3`. The `nidaqmx` Python package and numpy are NOT installed and the cRIO has no internet, but the NI-DAQmx C library works from Python through `ctypes.CDLL("libnidaqmx.so.1")` (enumeration, task creation and reads all succeeded). The controller therefore uses its own ctypes binding (`controller/io/daqmx_c.py`) and stays standard-library only** | The controller is written to that version. The runtime decision stands |
| 0.4 | Move the 9208, 9237 and both 9211s into the cRIO and read them with the channel setup from `daq_streamer.py`. **Partly done, measured through the C library:** device names are `cRIO1` and `Mod1`..`Mod7` (NOT `cRIO1Mod3`); product types read exactly `cRIO-9047`, `NI 9476`, `NI 9205 (DSUB)`, `NI 9208`, `NI 9208`, `NI 9211`, `NI 9211`, `NI 9237 (DSUB)`. Working calls: DAQmxGetSysDevNames, GetDevProductType, GetDevCompactRIOSlotNum, GetDevDOLines, GetDevAIPhysicalChans, CreateTask, CreateAICurrentChan (9208, +-0.022 A, internal shunt, on-demand), CreateAIVoltageChan (9205, differential, +-1 V, on-demand), CreateAIThrmcplChan (9211, K, degF, built-in CJC, on-demand), ReadAnalogF64, ClearTask, GetExtendedErrorInfo. A digital output write worked too: an on-demand task on `Mod1/port0/line0` (DAQmxCreateDOChan, DAQmxWriteDigitalLines) drove the line high for 1 s and low again and a relay wired to it clicked. **The 9237 bridge channel REFUSES on-demand (-201087, it needs a sample clock)**, as daq_streamer.py already runs it. **A transient reservation conflict:** the first DO write failed with -200022 (resource already reserved by a different task, Mod1) with no LabVIEW application deployed and nothing else of ours using DAQmx; about a minute later DAQmxTaskControl reserve succeeded on Mod1, Mod2 and Mod3 and the same write worked. Cause unknown; the backend retries with back-off and treats the module as failed meanwhile. Not yet exercised: sample-clock timing on the 9208, 9205 and 9237, the 9205 at a continuous rate, buffer draining. `python3 -m tools.daqmx_smoke` (from a copy of `crio/`, read-only) does those | Confirms the acquisition code carries over, and the module names on a cRIO |
| 0.5 | Measure the real update rate of each module. **One number so far: an on-demand 9211 read takes about 966 ms** (it runs from its own thread, so the scan never waits). **Sample-clock rates, measured on the cRIO-9047 with the benchmark wiring** (14 PTs on the general NI 9208 in slot 3 at the 100 Hz default, 2 PTs on the fast NI 9208 in slot 4 at 250 Hz, 8 thermocouples on two NI 9211s, 4 load cells on the NI 9237, 11 coil-sense channels on the NI 9205 at 200 Hz): (a) **the NI 9208's aggregate rate is 500 S/s per card, shared across its channels.** `DAQmxGetSampClkMaxRate` returned 500/N Hz per channel (1 channel 500, 2 250, 4 125, 8 62.5, 14 35.71, 16 31.25), identical with the default HIGH_RESOLUTION and with HIGH_SPEED ADC timing (setting HIGH_SPEED succeeded). Asking 14 channels for 100 Hz failed with -200332 (sample rate higher than the fastest the device supports) and the backend rebuilt the task in a loop (about 22 times in 2 minutes). **The general PT card therefore gives about 31-36 Hz per transducer when fully loaded (16 channels 31.25 Hz, 14 channels 35.7 Hz), and the fast card 250 Hz per channel with two.** The GC CSV at 50 Hz will therefore repeat values for the general PTs. This differs from the cDAQ-era README's claim of 100 Hz on a 16-channel 9208; the discrepancy is recorded, not explained. (b) The NI 9237 (DSUB) does not support the ADC timing mode (-200452, best effort) and its rate coerces to 1612.9 Hz; `DAQmx_AI_Filter_Enable` is also unsupported (-200452) on the 9208. (c) Scan timing with all of this running still passed (p99.9 jitter 0.24 ms, max 0.9 ms; one earlier 1-minute run had a single 2.05 ms excursion, plausibly a task rebuild). **Fix in the backend:** the rate asked of a module is clamped to `DAQmxGetSampClkMaxRate` for its channels (one log note per module; configured and actual rates in `status()`), configuration errors such as -200332 back off 30 s doubling to 5 min instead of rebuilding, and each unsupported best-effort property is warned once per module. The 9211 on-demand and the 9205 / 9237 continuous rates are as configured | Sets what a 200 Hz scan can actually see |
| 0.6 | **PASS on the cRIO-9047 (2026-11-16), at 200 Hz with SCHED_FIFO 40, mlockall and the manual GC policy all in effect, comms in its own process and two GC-like clients attached.** No I/O (`--io null`), one hour, 720 000 scans: jitter p50 0.008 / p99 0.023 / p99.9 0.037 / max 0.158 ms, scan work p99.9 0.60 ms, 0 overruns, 120 GC pauses of at most 0.125 ms, 0 telemetry frames missed by either client. Real I/O (`--io daqmx`, every input channel of all seven modules assigned, no output lines), two minutes after the 9208 rate fix: jitter p99.9 0.233 / max 0.392 ms, scan work p50 0.72 / max 2.08 ms, 0 overruns. Before that fix, the general 9208 task was rebuilt in a loop (see 0.5) and one 1-minute run had a single 2.05 ms jitter excursion. Real I/O, 30 minutes, 360 000 scans, same setup: jitter p50 0.004 / p99 0.147 / p99.9 0.221 / max 2.155 ms, scan work p99.9 1.28 / max 1.83 ms, 0 overruns, 60 GC pauses of at most 0.184 ms, 0 frames missed; PASS. The one 2.155 ms excursion was a late start (2.17 ms behind schedule) with normal scan work, so something outranked the scan briefly once in 30 minutes; at SCHED_FIFO 40 the scan sits below the kernel's interrupt threads (50) and possibly NI driver threads. It is within the acceptance limit and caused no overrun; not investigated further. Candidates if it matters: a higher `--rt-priority`, CPU isolation, or measuring with `cyclictest`. Still to do for this row: the run at `--hz 100`, and a run with valve output lines and the dead-man line assigned once the pinout exists. One finding already: the benchmark's load-generator clients inherited the scan's SCHED_FIFO priority (40) on the cRIO; `controller.loadgen` now returns itself to SCHED_OTHER at start (the real GC clients are on the laptop). Scan benchmark: an empty scan loop at 100 and 200 Hz with all input tasks running, for one hour, logging period and jitter. Built: on the controller, from `crio/`, run `python -m controller.bench --hz 200 --seconds 3600 --io daqmx --hardware <file> --comms process --clients 2 --csv scan200.csv`, then the same at `--hz 100`. It prints period, jitter (`\|period - nominal\|`) and lateness percentiles (p50, p99, p99.9, max), overruns, GC pauses, and PASS or FAIL against the numbers below; exit status 1 on FAIL. `--rt-priority N` and `--no-rt` select the real-time setup, `--clients N` attaches GC-like load generators, `--io null` is the same with no hardware | The acceptance test for Python on this target |
| 0.7 | Measure the coil current of every solenoid type and the igniter | Sizes the relay contacts and sets each channel's "energized" threshold for the feedback card |
| 0.8 | **Answered: NI 9476.** Bench-verified 2026-11-16: an on-demand DAQmx task on `Mod1/port0/line0`, written through the C library, switched a relay on for 1 s and off again (it clicked). The first attempt was refused with -200022 (Mod1 reserved by another task) and the same write succeeded a minute later; the cause was not found, so the backend retries reservation errors and refuses ARM while the relay module is unreserved. Still to record: the relay part numbers, and to confirm the 9476 can drive the relay coils and that a de-energized relay leaves the solenoid de-energized | The outputs are a DO module switching relays; the relays carry the coil current |
| 0.9 | With an output energized: kill the controller process, then pull Ethernet, then pull cRIO power. Record what the output does each time | The dead-man design depends on the answer |
| 0.10 | Check which NI watchdog facilities exist on this controller under Linux RT | A possible second layer under the dead-man relay |
| 0.11 | Choose and bench-test a missing-pulse relay for valve bus power | ARCHITECTURE §6.3 |
| 0.12 | **Answered: NI 9205 across 100 mOhm shunts (amps = volts / 0.1).** Measured on the bench with nothing wired: a floating NI 9205 differential input drifts by tenths of a volt (-0.42 to -0.66 V on ai0 within a second), which across 0.1 Ohm reads as several amps. Assign a valve's coil-sense channel only once its shunt is actually wired, or the controller will report false feedback faults. Still to record: shunt placement and polarity, and which input reads which output channel (the wiring file's `valves.<id>.senseChannel`; ARCHITECTURE §3.4) | Valve current feedback replaces the PANDA's `dcStatus` |
| 0.13 | Decide whether to replace the two 9211s with one faster, denser thermocouple module | Frees a slot and removes the slowest read on the stand |
| 0.14 | Fix the pad network: static addresses, which interface the cRIO binds to, cable or bridge | Needed by the protocol |

**Exit:** 0.3 passes. 0.6 shows the 99.9th percentile of scan jitter under 2 ms
and no overruns in an hour at the chosen rate. The output and feedback cards are identified and wired on the
bench. The behaviour in 0.9 is written down.

If 0.6 fails at 200 Hz, run at 100 Hz. If it fails at 100 Hz, the scan loop is
rewritten in C++ behind the same interfaces; phases 1 to 3 are unaffected.

## Phase 1 — The contract and a walking skeleton

No hardware. Goal: a valve click in the browser travels to a controller process
and back, with a simulated stand behind it.

| # | Task |
|---|---|
| 1.1 | Freeze [PROTOCOL.md](PROTOCOL.md) as version 1 after review |
| 1.2 | `crio/controller/`: process skeleton, scan loop with self-timing, the I/O interface, the comms process |
| 1.3 | `io/plant.py` and `server/crio/plant-server.js`: the existing JS simulators as the plant |
| 1.4 | `server/crio/link.js`: connect, reconnect, heartbeat with the stop-when-deaf rule, request/reply |
| 1.5 | `server/crio/remote-stand.js`: `RemoteStandController` with `snapshot()` in the existing shape. Written against a list of nodes (one for now): one link per node, commands routed by the owning node, telemetry merged, the node's capability list respected |
| 1.6 | `--driver=crio-sim` and `--driver=crio` in `server/index.js` and the startup window |
| 1.7 | Minimal controller state: valve outputs, `valve.set`, `safe_all`, telemetry |
| 1.8 | The `CRIO` link chip with scan rate and jitter |
| 1.9 | Tests on both sides, and CI running `npm test` plus the Python tests |
| 1.10 | A minimal ARM latch, pulled forward from 2.1 (superseded: ARM is now the physical valve-power relay, so the gate refuses every energizing command while disarmed and disarming drops all valves to de-energized), through the one command gate. The pages refuse to open any such valve while the stand reads disarmed, so without it no valve could be opened from the browser. ABORT, auto-disarm and the rest of 2.1 stay in Phase 2 |
| 1.11 | Comms is a thread or a process, chosen by `--comms thread` or `--comms process`, default `process` (ARCHITECTURE section 4.2). The boundary is the same either way: the scan talks to comms only through an inbox queue and a non-blocking outbox. `comms.py` makes the pipes, the supervisor (restart after a crash, no orphan on exit) and the worker threads for the simulator ops; `link.py` is the same code in both |

**Exit:** with `--driver=crio-sim`, the Control Grid, P&ID and Data pages work
against the local controller, and a recording produces a CSV in the existing
format.

## Phase 2 — Control core on the controller

No hardware. Goal: everything `state.js` and the loop modules do today, done by
the controller, with the same behaviour.

| # | Task | Ported from |
|---|---|---|
| 2.1 | ARM / DISARM / ABORT, the command gate, momentary actuators, auto-disarm, abort states | `server/state.js`, `force-valves.test.js` |
| 2.2 | `BangBang` block: band, max pulse, dwell, vent, leak limit, valve ownership | `gn2-press.js`, `bb-firmware.js`, `bangbang.js` |
| 2.3 | Regulator instances from config: tank press, GN2 press with its overpressure close, GOX purge with its start-of-sequence interlock | `gn2-press.js`, `gox-purge.js` |
| 2.4 | Stand-wide trips, including `abortAbove` | `bangbang.js`, `sequencer.js` |
| 2.5 | Tare in the controller, before unit conversion, with the existing refusals | `daq_streamer.py`, `state.js` |
| 2.6 | Link-loss policy and its tests | new |
| 2.7 | Bundle store: staged, active, previous; boot into last good | new |
| 2.8 | Black-box logger and `log.list` / `log.fetch` | new |
| 2.9 | Rebind the bang-bang cards, the GN2 card and the GOX purge card to blocks | `public/js/gn2-card.js`, `gox-purge.js`, `chrome.js` |
| 2.10 | `replay` I/O backend | new |
| 2.11 | Valve current feedback: amps, energized, and the commanded-versus-measured feedback fault with a settling time; shown on valve cards; the plant backend simulates coil current so it can be tested | `panda.js` `dcStatus` |

Each JS test file for a ported module is carried across case by case. A module's
port is done when every one of its cases has a passing Python counterpart.

### Phase 2 status

| Item | State |
|---|---|
| 2.1 ARM / DISARM / ABORT, the gate, momentary, auto-disarm, abort states | **Done.** ABORT applies `abortState` at once to every valve the abort sequence does not name, then starts `safety.abortSequenceId` for the valves it names; with no sequence, or one that cannot start, every abort state is applied directly (Phase 3; the un-named-valve rule came out of fault drill 7d). `forceValves` is `Stand.force_valves`, the `setValves` gate fail action (Phase 3) |
| 2.2 `BangBang` block | **Done**, except the vent / auto-vent side, which the PANDA owned and whose wiring the configs still mark unverified |
| 2.3 Regulator instances | Tank press, GN2 press with its overpressure close, and GOX purge: **done**. The purge loop's rule that starting any sequence turns it off first, and refuses the start if its valve cannot be closed: **done** (Phase 3) |
| 2.4 Stand-wide trips | `abortAbove`: **done**. Sequence abort conditions are guards round the sequence, and script `trip`s: **done** (Phase 3) |
| 2.5 Tare | **Done.** `tare` zeroes in the controller, with the refusal for a sensor a live regulator steers on; GC resolves `kind` and groups by node. The tank level tare stays on GC (it is arithmetic over two readings and the P&ID) and shares the legacy functions. "Not during a sequence": **done** (Phase 3) |
| 2.6 Link-loss policy | **Done**, including `ifSequenceRunning` (`finish` default, `abort`, `stop`; Phase 3, see PROTOCOL 6.3) |
| 2.7 Bundle store | **Done** for the active and the previous bundle on disk (`--state-dir`), booting into the last good one, with `hello.bundleSource`. `--driver=crio-sim` passes no state dir on purpose. **No staged bundle** and no `bundle.check`, `upload` or `get` (PROTOCOL 6.1) |
| 2.8 Black box | **Done.** `--log-dir`, one CSV per armed period, written on its own thread, `log.list` / `log.fetch`. GC lists the files per node (`GET /api/crio/logs`), streams a download (`GET /api/crio/logs/download/<node>/<name>`, control port only), and the header's recordings list shows them as a second group. `--driver=crio-sim` writes to `data/crio-blackbox/` (git-ignored) |
| 2.9 Card rebinding | Bang-bang, GN2 and GOX purge cards work through adapters in `remote-stand.js`; the GOX card is unchanged. The bang-bang card hides its PANDA-only controls (VENT, ABORT SIDE, auto-vent, predictive shutoff, board-PT tare) when the controller's snapshot says `pandaFeatures: false`, which is what the cRIO drivers say. Legacy drivers draw it exactly as before. The card's wording is still the board's ("board PT", "PUSH CONFIG", "config sent to Panda") |
| 2.10 Replay backend | **Done** (`--io replay --replay FILE`) |
| 2.11 Valve current feedback | **Done.** The controller checks coil current every scan and reports `amps`, `energized`, `fault`; the plant backend simulates it and `sim.feedback` forces a value to drill a fault (GC: `simCommand({id, amps})`, `POST /api/sim/valve`). GC fills `valves[id].dc` in the shape the pages read, and a fault shows on the Control Grid card and the valve hover card (so also on the P&ID) in the existing colours. A fault is an alert unless `feedback.trip` is set (D3a). The per-valve trip option is not built |
| Header sync chip | **Done.** A node whose configuration differs from the screen's shows `CONFIG DIFFERS` on its link chip (warn colour); in sync is in the tooltip only |
| Auto-vent | **Not ported.** The PANDA's vent / auto-vent side is not on the controller, and its controls are hidden on the cRIO drivers |
| COPV press step | **Done as a script** (3.8): `scripts/moe/example.py`, `copv_press` with a hold point per step; the tool's window drives it on the cRIO drivers |
| Shutdown of `crio-sim` | Verified on Windows: a real Ctrl+C (CTRL_C_EVENT to the server's console) made GC log SAFE ALL and DISARM, stop the plant, print "Stopped." and exit, and the Python child exited with it. A GC killed outright also takes the controller with it (its stdin closes). Not tried on Linux or macOS |

One behaviour differs from the legacy stand on purpose. A hand command that
takes a regulator's valve toward safe is accepted and turns the regulator off,
for every regulator. Legacy refused it for the tank loops and accepted it for
the GN2 loop.

**Exit:** in the simulator, an operator can arm, pressurize both tanks on
bang-bang, trip an abort, and clear it, and can pull the GC process mid-test and
see the controller follow the link-loss policy.

## Phase 3 — StandScript and sequences

No hardware. Goal: scripts and timeline sequences both run on the controller.

| # | Task |
|---|---|
| 3.1 | Checker: parse with `ast`, whitelist, name resolution against the stand config, diagnostics with file and line |
| 3.2 | Interpreter: rules, `ton`/`tof`/edges, variables, parameters, the per-scan step budget, faults |
| 3.3 | Sequences: `wait`, `at`, `wait_until`, `guard`, `run`, `hold_point` |
| 3.4 | `trip`, `permit`, `@when` |
| 3.5 | Compile JSON timeline sequences, gates and abort conditions onto the same engine; port `sequencer.test.js` |
| 3.6 | `server/crio/program-store.js`: `scripts/<stand>/`, check, bundle, upload, activate, the sync chip, the generated `standscript.pyi` |
| 3.7 | Scripts page: editor, diagnostics, upload, online view, parameters, hold-point Proceed |
| 3.8 | Rewrite the COPV Press Tool as a script with hold points; keep the tool's panel as its front end |
| 3.9 | Write Draco's and MOE's interlocks and trips as scripts, and review them as a team |
| 3.10 | A script author's guide in the user's guide, with worked examples |

### Phase 3 status (controller half)

| Item | State |
|---|---|
| 3.1 Checker | **Done.** `crio/controller/script/check.py`; `python -m controller.script check <dir> --config <stand.json>` from `crio/`, exit 1 on any error. Diagnostics carry file, line, column and message |
| 3.2 Interpreter | **Done.** `script/interp.py`: generator-based, per-scan step budget per unit, faults with file and line, per-call-site `ton`/`tof`/`rising`/`falling`, parameters with limits that survive a restart |
| 3.3 Sequences | **Done.** `wait`, `at`, `wait_until`, `hold_point`, `run`, `return`, `guard`; `seq.start`, `seq.stop`, `seq.proceed`, `seq.list`; the `sequence` telemetry block and `sequence`, `hold`, `fault` events |
| 3.4 `trip`, `permit`, `@when`, `@rule` | **Done.** Trips in the SAFETY phase, rules and `@when` in SCRIPTS, permits inside `Stand.gate()`; a valve held by a rule shows `owner: "rule:<name>"` |
| 3.5 JSON timeline sequences on the same engine | **Done.** `script/timeline.py`; every case of `sequencer.test.js` that can apply and all of `force-valves.test.js` are ported (`tests/test_timeline.py`). The Panda autosequencer cases cannot apply |
| Bundle | **Done.** `scripts` travel next to `stand`; activation checks them and refuses the whole bundle with structured diagnostics; `bundle.check`, `param.set`, `rule.enable` |
| 3.6 Program store | **Done.** `server/crio/program-store.js`: `scripts/<stand>/` (override `--scripts=` or `meta.scriptsDir`), backups before a save, a debounced folder watch, scripts in the bundle, check by the controller (or the local CLI checker with no controller), the generated git-ignored `standscript.pyi`. Routes (control port only): `GET /api/scripts`, `POST /api/scripts/check`, `PUT /api/scripts/<name>`, `POST /api/params`, `POST /api/rules/enable`, `POST /api/sequence/proceed`. The sync chip says why it differs; a refusal's diagnostics are kept for the Scripts tab and logged once. Sequences and hold points work from the existing sidebar (`remote-stand.js`'s `sequencer`), script sequences listed from `seq.list` |
| 3.7 Scripts page | **Done as its own page** (`public/scripts.html`, `page-scripts.js`, `scripts-tab.js`, `script-editor.js`; nav tab and page only on the cRIO drivers; it began as a tab of the Config page): files, editor (completion, notebook cells, indentation) with diagnostics, online view (sequence and line, rules, variables, parameters, faults, sync state). Not built: upload as a separate step (a save is check then activate), a debugger, a diff against the controller's copy |
| 3.8 COPV Press Tool as a script | **Done.** The panel starts `copv_press` and its Proceed is the hold point's; `stand.pressStep` is an adapter (start or proceed, stop, vent) over the sequencer. MOE's example was extended (three target parameters, a timeout parameter, published step and target variables, a final hold point). All thresholds are still placeholders. The legacy press-step tool is untouched on legacy drivers |
| 3.9 The real interlocks | **Not done, on purpose.** A team review. The two examples are worked examples with placeholder thresholds |
| 3.10 Author's guide | **Not done.** SCRIPTING.md sections 8 and 9 describe the workflow as built; the user's guide has no script-author chapter yet |
| Armed activation | A change to sequences alone reaches the controller while armed (a retimed autosequence, a new script file that holds only sequences, an edited docstring: the controller no longer counts the inert `from standscript import *` or a module docstring as a non-sequence change, which made a new file look like a rule change). Anything else is refused "disarm first", shown as differing, and goes in on disarm |

**Exit:** the shipped HOT FIRE sequence runs in the simulator from both the
timeline form and a script form with the same valve timing, and a replay of a
recorded hot fire through the trips gives the expected result.

## Phase 4 — Real I/O

Needs the cRIO and the output modules.

| # | Task |
|---|---|
| 4.1 | `io/daqmx.py` inputs: the acquisition code from `daq_streamer.py`, restructured to publish into the input image |
| 4.2 | `io/daqmx.py` outputs: digital output tasks, normally-open polarity, the dead-man toggle |
| 4.3 | The cRIO wiring section of the hardware files for Draco and MOE; validation that a valve's safe state is its de-energized state |
| 4.4 | Channels tab: cRIO modules and output lines in place of PANDA DC channels |
| 4.5 | `crio/deploy/`: install, update, start at boot, roll back; one command from the GC laptop |
| 4.6 | Valve current feedback from the analog card: channel map, scaling and thresholds in the wiring file |
| 4.7 | Bench test: every input against a known source, every output against a meter or an unpressurized valve |

### Phase 4 status (hardware-independent half)

Done and tested without hardware (the tests run against a fake `nidaqmx`,
`crio/tests/fake_nidaqmx.py`, which models only what the code is known to use):

| # | Done | Still needs hardware |
|---|---|---|
| 4.1 | `io/daqmx.py` inputs: one task per module on its own thread (9208 x2 HIGH_SPEED, the fast one at a higher rate; 9237 continuous; 9211s on-demand from their own threads; 9205 differential ±1 V), newest sample published, conversion and tare ported from `daq_streamer.py`, per-channel invalid reasons (open circuit, unassigned, module missing, stale), a failed task rebuilt | Device names and product-type strings are now measured (0.4). Still unrun: the 9205 task at a continuous rate and its valid channels, one task per channel instead of a range, sample-clock timing, buffer draining. Rates are the Phase 0.5 measurement |
| 4.2 | Outputs: one on-demand digital-output task writing every assigned valve line, the ARM line and the dead-man line each scan from a writer thread; `Valve.energized` polarity; lines forced low while the ARM line is low; a valve with no line refused at the gate; ARM refused with no `armLine` or no working relay module | The NI 9476 task itself (`add_do_chan`, `write` of a bool list) was written from memory; the line states on task close, process death and power loss (0.9) |
| 4.3 | The `crio` wiring format, `config/hardware-crio.example.json` (every Draco sensor and valve, all unassigned), validation in Python and JS (same rules), `wiring` in the bundle and part of the armed-activation comparison, `--hardware-config` for `--driver=crio`, `--hardware` for `--io daqmx` | The MOE file; the real slot, channel and line assignments (ARCHITECTURE §3.4 lists what the hardware team must say); the "safe state is the de-energized state" check is built in the controller's `configure()` (with a `safeStateException` + reason opt-out) |
| 4.4 | Config > Channels on `--driver=crio` edits the `crio` section (module slots, sensor module and channel and metadata, valve relay line and coil sense, ARM and dead-man lines); saving follows the legacy rules (refused while armed, backed up) then sends the bundle | A look at it with real wiring |
| 4.5 | `crio/deploy/` (PowerShell, a POSIX twin, `remote-install.sh`, `crio-deploy.conf`, README); every NI Linux RT assumption is marked UNVERIFIED and set in one file | A run against a real cRIO |
| 4.6 | Coil amps from the 9205 as `Inputs.feedback`; `has_feedback` and the `feedback` capability follow the assignments | Shunt placement and polarity, thresholds from 0.7 |
| 4.7 | | All of it |

**Exit:** on the bench, every channel in both wiring files is verified by
actuating or stimulating it, and the tests from 0.9 are repeated with the real
controller and the dead-man relay in place.

## Phase 5 — Stand integration

| # | Step | Passes when |
|---|---|---|
| 5.1 | Install the cRIO, output wiring, arm relay and dead-man on the stand | Wiring matches the hardware file, checked by a second person |
| 5.2 | Unpressurized valve walk: every valve from GC, watched at the valve | Every tag moves the right valve in the right direction |
| 5.3 | Calibration check: every PT against a reference gauge, load cells against known weights, TCs against ambient and an ice bath | Readings agree with the last cDAQ calibration within tolerance |
| 5.4 | Fault drills, unpressurized: pull the GC Ethernet, kill the GC server, kill the controller, cut cRIO power, hit the e-stop, each while armed with valves open | The stand ends safe every time, by the layer expected |
| 5.5 | Dry run of every sequence, unpressurized | Timing matches the timeline; the black box and CSV agree |
| 5.6 | Low-pressure GN2: bang-bang on both tanks, leak check, trips set low and tripped on purpose | Regulation is inside the band; each trip aborts |
| 5.7 | Waterflow or cold flow with the full sequence | A complete data set from both recordings |
| 5.8 | Go / no-go review, then hot fire | Team sign-off |

Nothing in 5.6 onward happens until every drill in 5.4 has passed.

## Phase 6 — Cutover and cleanup

After one full test campaign on the cRIO.

| # | Task |
|---|---|
| 6.1 | Tag `main` as `pre-crio`; merge `crio-migration` |
| 6.2 | Delete the code in the table below |
| 6.3 | Make `crio-sim` the default driver |
| 6.4 | Rewrite README sections: Connecting real hardware, Bang-bang pressure control, Safety model, Comms loss, Architecture, Testing. Update `GC_USERS_GUIDE.md`. Archive `HANDOVER_COMMS.md` |

## Phase 7 — The launch vehicle: GSE cRIO plus avionics

Later, and dependent on the avionics design. Phases 1 to 6 keep it possible;
this phase does it. See ARCHITECTURE §7.

| # | Task |
|---|---|
| 7.1 | Agree the avionics interface: transport, message format, what it reports, what it accepts, its own safety behaviour on link loss |
| 7.2 | Decide how cross-node logic is coordinated (D10) and how an abort reaches both nodes without GC (D11) |
| 7.3 | `nodes` in the stand config; split MOE's valves and sensors between `gse` and `vehicle` |
| 7.4 | The `avionics` node adapter in GC, or PROTOCOL.md implemented on the avionics side |
| 7.5 | Per-node link chips, sync state and capability-driven controls on the pages |
| 7.6 | Per-node script folders and deployment; the checker's cross-node refusal |
| 7.7 | A simulated avionics node, so the two-node stand can be exercised with no hardware |
| 7.8 | Integration: fault drills with each node and each link failed in turn, then a full dry countdown |

**Exit:** GC operates MOE's GSE and vehicle together on one set of screens, and
every drill in 7.8 ends with both nodes safe.

### What gets deleted at cutover

| File | Replaced by |
|---|---|
| `server/hal/panda.js`, `bb-protocol.js`, `bb-firmware.js`, `sequence-protocol.js` and their tests | The cRIO controller; nothing speaks the PANDA protocol any more |
| `server/hal/nidaq.js`, `server/hal/devices/daq_streamer.py` | `crio/controller/io/daqmx.py` |
| `server/hal/composite.js`, `udp.js`, `serial.js`, `index.js` | `server/crio/link.js` |
| `server/bangbang.js`, `gn2-press.js`, `gox-purge.js`, `press-step.js`, `sequencer.js` | Controller blocks and the script engine; GC keeps thin request wrappers |
| `server/state.js` | `server/crio/remote-stand.js` on GC, `crio/controller/stand.py` on the cRIO |
| `server/tools/panda-tap.js`, `tap-hub.js` | A protocol tap on the cRIO link, if wanted |
| `server/hal/simulator.js`, `sim-moe.js` | **Kept**, behind `plant-server.js` |

## Feature parity checklist

Everything the current system does, and where it lands. A row is done when it
works in the simulator and has a test.

| Feature | Phase |
|---|---|
| Valve command, toggle, SAFE ALL, momentary auto-revert | 1, 2 |
| ARM, DISARM, ABORT, clear, auto-disarm, abort sequence | 2 |
| Safe-direction commands always permitted | 2 |
| One owner per valve; owned valves drawn yellow | 2 |
| Tank bang-bang with max pulse, dwell, auto-vent, leak trip, `abortAbove` | 2 |
| GN2 press loop, overpressure close, selectable PT | 2 |
| GOX purge loop and its sequence interlock | 2 |
| Tare, tare all, clear, tare chip, refusals | 2 |
| Per-channel "why no reading" status | 1, 4 |
| Timeline autosequences, gates, gated valve steps, `setValves`, fail sequences | 3 |
| Sequence keybinds, confirm, sidebar HOLD display | 3 |
| COPV Press Tool | 3 |
| Config save rules while armed; reload of every station | 3 |
| CSV recording with events, derived columns, `.meta.json` | 1 |
| PT and valve alerts, timers, spectator, PIN | unchanged |
| Link chips with age | 1 |
| Valve current feedback (`dcStatus`) | 2 (simulated), 4 (real card) |
| Predictive valve shutoff | **dropped unless someone asks for it**; it was a PANDA firmware feature |
| PANDA autosequencer option | dropped; every sequence runs on the cRIO |
| Board-side PT and its separate tare | dropped; the regulator reads the same transducer the screen does |

## Open decisions

These need an answer from the team, not from the code.

| # | Decision | Needed by | Recommendation |
|---|---|---|---|
| D1 | Link-loss policy: finish the sequence then safe, abort at once, or hold | Phase 2 | Finish, then safe and disarm at 10 s. Needs a safety review |
| D2 | ~~Output module~~ | | **Decided:** an NI-9476 digital output module switching relays |
| D3 | ~~Keep valve current feedback~~ | | **Decided:** kept, on an NI-9205 across 100 mOhm shunts |
| D3a | Is a valve feedback fault an alert, or a trip | Phase 2 | An alert by default, with a per-valve option to make it a trip |
| D4 | Replace the 9211s | Phase 0 | Yes if an 8-slot chassis is not available; otherwise optional |
| D5 | Dead-man relay part and where it sits in the valve power path | Phase 0 | Downstream of the e-stop, upstream of the output modules' supply |
| D6 | Does a rule fault abort the stand | Phase 3 | Yes |
| D7 | May rules and trips be activated while armed | Phase 3 | No |
| D8 | Where scripts live: one folder per stand in this repo | Phase 3 | Yes, `scripts/draco/`, `scripts/moe/`, tracked |
| D9 | Shared token for the cRIO link, and who may be commander | Phase 1 | One commander, token in the stand config |
| D10 | How logic spanning the GSE cRIO and the avionics is coordinated: by GC, by the cRIO leading over the umbilical, or by hardwired signals | Phase 7 | Start with GC coordinating; move sequencing to the cRIO if the avionics link allows |
| D11 | How an abort on one node reaches the other without GC | Phase 7 | A hardwired abort line between them |
| D12 | Does the avionics speak PROTOCOL.md, or does GC carry an adapter for its own protocol | Phase 7 | Adopt PROTOCOL.md if the avionics can; otherwise an adapter |

## Risks

| Risk | Effect | Mitigation |
|---|---|---|
| DAQmx is not usable from Python on the cRIO's Linux RT image | The runtime decision is wrong | Test 0.3 came first and passed: the `nidaqmx` package is not installed, but the C library works through ctypes. Fallback, if that ever stops being true, is a small C or C++ I/O process with the Python logic unchanged above it |
| Python scan jitter is too high | Late valve commands | Test 0.6; two-process design; fall back to 100 Hz, then to a C++ scan loop |
| Outputs stay energized when the controller dies | A valve held open with nothing in control | Test 0.9; the dead-man relay; fail-safe wiring |
| The Python ports drift from the JS behaviour | An interlock that used to hold no longer does | Case-by-case test porting; the JS stays until its counterpart passes |
| The branch lives a long time | Painful merges | Additive changes only until Phase 6; merge `main` in often |
| Scripts give members more authority than they are ready for | An unreviewed interlock change on test day | The check and upload path, activation rules, the sync chip, scripts tracked in git and reviewed like code |
| Two stands, one controller design | MOE flight-side differences surface late | Build and test both wiring files from Phase 1 on |
| The avionics interface is not defined yet | Phase 7 rework, or single-cRIO assumptions baked into GC | Node ids, per-node links and capability lists are in from Phase 1; the avionics is behind an adapter |
