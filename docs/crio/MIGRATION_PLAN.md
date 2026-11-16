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
| 0.1 | Record the exact controller model and slot count | Six modules need an 8-slot chassis (ARCHITECTURE §3.1) |
| 0.2 | Install the NI Linux RT image and NI-DAQmx; get SSH access; set all slots to Real-Time (NI-DAQmx) mode | Baseline |
| 0.3 | Record the Python version on the image and confirm `import nidaqmx` works on the controller | The controller is written to that version. **If `nidaqmx` cannot run on the target, stop and revisit the runtime decision** |
| 0.4 | Move the 9208, 9237 and both 9211s into the cRIO and read them with the channel setup from `daq_streamer.py` | Confirms the acquisition code carries over, and the module names on a cRIO |
| 0.5 | Measure the real update rate of each module | Sets what a 200 Hz scan can actually see |
| 0.6 | Scan benchmark: an empty scan loop at 100 and 200 Hz with all input tasks running, for one hour, logging period and jitter | The acceptance test for Python on this target |
| 0.7 | Measure the coil current of every solenoid type and the igniter | Sizes the relay contacts and sets each channel's "energized" threshold for the feedback card |
| 0.8 | Record the digital output card and relay part numbers, and confirm the card can drive the relay coils and that a de-energized relay leaves the solenoid de-energized | The outputs are a DO card switching relays; the relays carry the coil current |
| 0.9 | With an output energized: kill the controller process, then pull Ethernet, then pull cRIO power. Record what the output does each time | The dead-man design depends on the answer |
| 0.10 | Check which NI watchdog facilities exist on this controller under Linux RT | A possible second layer under the dead-man relay |
| 0.11 | Choose and bench-test a missing-pulse relay for valve bus power | ARCHITECTURE §6.3 |
| 0.12 | Record the analog feedback card, how current is sensed (shunt or hall sensor, and its scaling to amps), and which input reads which output channel | Valve current feedback replaces the PANDA's `dcStatus` |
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
| 1.11 | Comms is a thread for now, not the separate process of ARCHITECTURE section 4.2. The boundary is kept: the scan talks to comms only through an inbox queue and a non-blocking outbox. The process split is deferred, and is a change to `link.py` and those two objects |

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
| 2.1 ARM / DISARM / ABORT, the gate, momentary, auto-disarm, abort states | **Done.** ABORT starts `safety.abortSequenceId` when the config has one and the sequence can start, and applies the abort states directly otherwise (Phase 3). `forceValves` is `Stand.force_valves`, the `setValves` gate fail action (Phase 3) |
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
| 3.7 Scripts page | **Done as a tab of the Config page** (`public/js/scripts-tab.js`, hidden on legacy drivers): files, editor with diagnostics, online view (sequence and line, rules, variables, parameters, faults, sync state). Not built: upload as a separate step (a save is check then activate), a debugger, a diff against the controller's copy |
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
| D2 | ~~Output module~~ | | **Decided:** a digital output card switching relays |
| D3 | ~~Keep valve current feedback~~ | | **Decided:** kept, on an analog input card |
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
| `nidaqmx` for Python does not run on the cRIO's Linux RT image | The runtime decision is wrong | Test 0.3 comes first. Fallback is a small C or C++ I/O process with the Python logic unchanged above it |
| Python scan jitter is too high | Late valve commands | Test 0.6; two-process design; fall back to 100 Hz, then to a C++ scan loop |
| Outputs stay energized when the controller dies | A valve held open with nothing in control | Test 0.9; the dead-man relay; fail-safe wiring |
| The Python ports drift from the JS behaviour | An interlock that used to hold no longer does | Case-by-case test porting; the JS stays until its counterpart passes |
| The branch lives a long time | Painful merges | Additive changes only until Phase 6; merge `main` in often |
| Scripts give members more authority than they are ready for | An unreviewed interlock change on test day | The check and upload path, activation rules, the sync chip, scripts tracked in git and reviewed like code |
| Two stands, one controller design | MOE flight-side differences surface late | Build and test both wiring files from Phase 1 on |
| The avionics interface is not defined yet | Phase 7 rework, or single-cRIO assumptions baked into GC | Node ids, per-node links and capability lists are in from Phase 1; the avionics is behind an adapter |
