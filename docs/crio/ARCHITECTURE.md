# GC-4 on the NI cRIO — Architecture

Status: **proposed**, branch `crio-migration`. Nothing here is built yet.

This is the target design for moving the stand's data and control system from
the NI cDAQ + PANDA board onto one NI CompactRIO. Companion documents:

| Document | What it covers |
|---|---|
| [ARCHITECTURE.md](ARCHITECTURE.md) | This file: who owns what, how the pieces fit, the safety model |
| [SCRIPTING.md](SCRIPTING.md) | StandScript, the PLC-style language that runs on the cRIO |
| [PROTOCOL.md](PROTOCOL.md) | The wire protocol between the GC computer and the cRIO |
| [MIGRATION_PLAN.md](MIGRATION_PLAN.md) | Phases, exit criteria, open decisions, what gets deleted |

## Decisions already made

| Question | Decision |
|---|---|
| Controller hardware | cRIO-904x / 905x (runs NI-DAQmx on the controller itself) |
| What the cRIO takes over | Everything: all sensors, all valves, the igniter. The cDAQ chassis and the PANDA board retire |
| Where control logic runs | On the cRIO: bang-bang, autosequences, scripts, interlocks, abort trips |
| Where it is written and operated from | The GC computer: edit, check, upload, start, stop, tune, watch |
| cRIO program language | Python on NI Linux Real-Time. No LabVIEW |
| Control loop rate | 100–200 Hz scan |
| Valve drive | A cRIO NI-9476 digital output module switches relays; the relays switch the solenoids |
| Valve feedback | A cRIO NI-9205 analog input module measures the voltage across a 100 mOhm shunt in each coil circuit |
| Beyond one cRIO | The design must extend to a cRIO for the ground support equipment working alongside the team's own avionics stack on the launch vehicle. See §7 |

## 1. The change in one picture

Today the GC computer is the controller. It reads the cDAQ over a Python
sidecar, runs every interlock and sequence in Node, and sends coil commands to
the PANDA over USB serial. The one exception is tank bang-bang, which was moved
onto the PANDA so that it survives a dead laptop.

```
TODAY
  browsers ── HTTP/SSE ── GC-4 Node server ──┬── stdio ── daq_streamer.py ── cDAQ-9189 (9208, 9237, 9211 x2)
              (authority: interlocks,        └── USB serial ── PANDA (valves, igniter, tank bang-bang)
               sequences, GN2/GOX loops)

AFTER
  browsers ── HTTP/SSE ── GC-4 Node server ── Ethernet (TCP) ── cRIO controller (Python, NI Linux RT)
              (operator station: screens,                        (authority: every valve, interlock,
               config, script editor, CSV,                        loop, sequence, script and trip)
               PIN, spectator)                                         │
                                                                  C Series modules: 9208, 9237, 9211 x2,
                                                                  digital outputs for valves and igniter
```

The rule the new split follows is the one the README already states for
bang-bang, applied to everything: **whatever can move a valve runs next to the
valve, and keeps running when the laptop, the browser or the cable dies.**
The GC computer becomes an operator station. It can ask; the cRIO decides.

## 2. Who owns what

| Concern | Today | After |
|---|---|---|
| Sensor acquisition, unit conversion, tare | `daq_streamer.py` on the laptop | cRIO controller |
| Valve and igniter outputs | PANDA | cRIO digital output modules |
| ARM / DISARM / ABORT state | `server/state.js` | cRIO. GC mirrors it |
| Valve interlocks (`requiresArm`, safe-direction always allowed, one owner per valve) | `server/state.js` | cRIO. GC may pre-check for a friendlier message, but the cRIO's answer is the answer |
| Tank bang-bang (LOX, fuel) | PANDA firmware | cRIO, `BangBang` block |
| GN2 COPV press loop | `server/gn2-press.js` | cRIO, `BangBang` block |
| GOX purge loop | `server/gox-purge.js` | cRIO, `BangBang` block on a temperature |
| COPV press steps | `server/press-step.js` | cRIO, a StandScript sequence with operator hold points |
| Autosequences, gates, abort conditions | `server/sequencer.js` (or the PANDA autosequencer) | cRIO. The JSON timeline compiles to the same engine scripts run on |
| Custom logic | not possible without editing the server | StandScript, uploaded from GC |
| Loss-of-link behaviour | PANDA heartbeat watchdog | cRIO link watchdog plus a hardware dead-man on valve power |
| Full-rate data | not kept (CSV at 50 Hz) | cRIO black-box log at scan rate, fetched by GC after the test |
| CSV recording, metadata sidecar | `server/recorder.js` | unchanged, fed from cRIO telemetry |
| Screens, P&ID, alerts, timers, PIN, spectator | GC | unchanged |
| Config files and their editors | GC | GC. The cRIO receives a compiled copy and reports its hash |

## 3. Hardware

### 3.1 Module plan

The acquisition modules move from the cDAQ chassis into the cRIO, joined by the
output and coil-sense modules. The team has chosen these seven:

| Role (wiring id) | Module | Channels | Note |
|---|---|---|---|
| Relays (`relays`) | NI 9476 | 32 digital outputs (24 V sourcing) | Drives the relays that switch the solenoids and the igniter; one line drives the ARM relay and one is proposed as the dead-man toggle. The relays carry the coil current, not the module |
| Coil current (`coilSense`) | NI 9205 | 16 differential inputs | Measures the voltage across a 100 mOhm shunt in each coil circuit (amps = volts / 0.1) |
| Pressure, 4–20 mA (`pt`) | NI 9208 | 16 | As today |
| Fast pressure (`ptFast`) | NI 9208 | 16, a couple used | A second 9208 that carries only the bang-bang regulator PTs, so that with so few channels it samples faster |
| Thermocouples (`tc`, two modules) | NI 9211 x2 | 8 | As today. Slow, and two slots; see open decisions |
| Load cells (`lc`) | NI 9237 | 4 | As today |

That is seven modules, so the controller needs an **8-slot chassis**. A 4-slot
unit does not fit, and a 6-slot unit is one short. Slot numbers and which
channel each sensor and valve uses are not decided: the wiring file (§3.4)
carries them, every one may be left unassigned, and filling them in is a
configuration task.

### 3.2 What replaces the PANDA

The PANDA retires completely. Nothing in the new system speaks its protocol.

1. **Coil drive.** The NI 9476 switches a relay per valve and the relay
   switches the solenoid. The module only has to drive relay coils, so its
   per-channel current rating is not the limit; the relay contacts are. The
   relay's de-energized contact must leave the solenoid de-energized. The
   controller writes one line per wired valve, every scan, from
   `Valve.energized(state)` (so a normally-open valve's line is high to close
   it). A valve with no line assigned in the wiring can never be energized: the
   command gate refuses any command that would power it, and says why.
2. **Valve feedback.** The NI 9205 measures the voltage across a 100 mOhm
   shunt in each solenoid circuit (differential, ±1 V range by default; amps =
   volts / 0.1). The controller turns that into, per valve: the current in
   amps, whether the coil counts as energized (above a per-channel threshold),
   and whether that agrees with what was commanded. A disagreement that lasts
   longer than a settling time is a **feedback fault** on that valve. It is
   shown on the valve card, logged, readable from scripts, and can be made a
   trip. This is what `dcStatus` did, with one improvement: the check runs on
   the controller every scan, so a relay that failed to pull in or a welded
   contact is caught whether or not GC is connected.
3. **Arm relay.** The PANDA has a physical arm latch. Keep a physical arm relay
   on valve bus power, driven by one NI 9476 line (`armLine` in the wiring), in
   series with the key switch and e-stop. The controller refuses to ARM while
   `armLine` is unassigned or the NI 9476 is not working, and while the ARM
   line is low it drives every valve line low as well.
4. **Dead-man on valve power.** See §6.3. This is the replacement for the
   PANDA's own watchdog and it must not depend on any software on the cRIO.
   One NI 9476 line (`deadmanLine`) is proposed as the toggle; the controller
   flips it once per scan from the same output image, so a stalled scan or a
   stuck write stops the toggle on the wire.
5. **Igniter.** Its own output channel, its own relay, in series with the arm
   key. Never shared with a valve module's common supply.

### 3.3 Fail-safe by wiring

Every valve's `safeState` in `stand.json` must be its de-energized state. That
is already the convention (`normallyOpen` vents, normally-closed press and run
valves) and it becomes load-bearing: removing valve bus power is then always the
same as SAFE ALL, and it is the only safing action that works with the cRIO
dead. The controller refuses to load a config where a valve's `safeState`
disagrees with its `normallyOpen` wiring, unless that valve is explicitly marked
as an accepted exception. This is built, in the controller's `configure()`: a
bundle in which a valve's `safeState` is not its de-energized state (`open`
means `normallyOpen: true`, `closed` means not) is refused, and the error names
each such valve. A valve opts out with `"safeStateException": true` and a
required `"safeStateExceptionReason"` string; it is accepted, and an error-level
log line names it and the reason at every activation. Legacy drivers never see
this. The gate also treats a command as energizing by `Valve.energized(state)`,
which honours `normallyOpen`.

### 3.4 The wiring file, and questions for the hardware team

The `crio` section of a hardware file (`config/hardware-crio.example.json` is the
template; PROTOCOL §6.1 says how it reaches the controller) names the modules
(id, role, product, slot or null), then for every sensor its module and
channel plus the metadata the cDAQ wiring carries (PT `maxPsi`/`zeroMa`, TC
`type`/`offset`, load-cell calibration and excitation), for every valve its relay
line, its NI 9205 coil-sense channel and shunt (default 0.1 ohm), and the ARM and
dead-man lines. Every assignment may be null. The controller runs on what is
filled in and says what is not: unassigned sensors read invalid with the reason,
and unwired valves cannot be energized. `io/daqmx.py` builds one DAQmx task per
module from it; the Config > Channels tab edits it on `--driver=crio`.

Questions for the hardware team (nothing below has been guessed; the code runs
with each left open):

1. Where is each shunt: in the high side of the coil supply or in the return? A
   high-side shunt puts the coil supply voltage (24 V?) on the NI 9205 as common
   mode, and its inputs tolerate about ±10 V. This decides whether the
   differential inputs are usable as wired.
2. What polarity does each shunt voltage have when the coil conducts? A reversed
   shunt reads negative and the "energized" threshold never trips; there is no
   per-channel sign option yet.
3. What is the supply voltage and the largest coil or inrush current (0.7)? The
   9205 range is ±1 V (10 A across 0.1 ohm); ±0.2 V resolves finer but rails at
   2 A.
4. Which line of the NI 9476 is the ARM relay, which is the dead-man, and which
   line is each valve and the igniter? Is the ARM relay's coil fed from a line
   of the same module that it powers the other relays from?
5. What do the NI 9476 lines do when the task is closed, when the controller
   process dies and when the chassis loses power (0.9)? The controller drives
   every line low before closing the task, but a crash is not a close.
6. Which NI 9208 is which (slot)? Both are the same model, so the controller
   cannot tell them apart without a slot. Likewise the two NI 9211s.
7. Which chassis is it (0.1)? An 8-slot model is needed; the DAQmx device names
   on the target (`cRIO1Mod3`?) are assumed and unverified.
8. Which sensors are the bang-bang regulator PTs that go on the fast NI 9208
   (`stand.json` has PT4 for the oxidizer loop and PT14 for the fuel loop)?
9. Which PTs need more than ~35 Hz? Only those should go on the fast NI 9208.
   (A NI 9208 samples 500 S/s per card shared by its channels: 14 channels get
   35.7 Hz each, 2 get 250 Hz each; MIGRATION_PLAN 0.5.)

## 4. The cRIO controller

One Python program, kept in this repo under `crio/`, deployed to the cRIO over
SSH. It depends on the standard library and the NI-DAQmx C library (used through
`ctypes`, see 4.2), nothing else.

```
crio/
  controller/
    __main__.py        entry point: load the last good config and program, start
    scan.py            the scan loop
    stand.py           ARM / ABORT state, the valve command gate, interlocks
    blocks/bangbang.py the hysteresis regulator (tank press, GN2 press, GOX purge)
    script/            StandScript: checker, compiler, interpreter
    sequences.py       JSON timeline autosequence -> the script engine's form
    link.py            TCP server, heartbeat, telemetry
    blackbox.py        full-rate log to the cRIO's disk
    watchdog.py        dead-man output, scan overrun detection
    io/
      base.py          the I/O interface: read inputs, write outputs, status
      daqmx.py         real modules (acquisition code carried over from daq_streamer.py)
      plant.py         simulated I/O, backed by GC's existing physics simulators
      replay.py        plays a recorded CSV back as inputs
  tests/               run on any laptop, no hardware
  deploy/              install and update scripts
```

### 4.1 The scan cycle

The controller is a PLC: one loop, fixed period, the same order every time.

```
every scan (5–10 ms):
  1. INPUTS    take the newest sample from every module into the input image;
               mark channels with no fresh sample as invalid
  2. SAFETY    hardware watchdog kick, link watchdog, stand-wide trips
               (abortAbove, script `trip` rules). Runs before everything else,
               and can only move the stand toward safe
  3. BLOCKS    bang-bang regulators
  4. SCRIPTS   cyclic rules, then running sequences (see SCRIPTING.md)
  5. GATE      every valve command from steps 2–4 and from the operator passes
               the same interlock check; the survivors update the output image
  6. OUTPUTS   write the output image to the modules
  7. PUBLISH   hand the scan's snapshot to the comms process and the black box
```

Two properties matter more than the rate:

- **Nothing in the scan waits on the network or the disk.** Telemetry and
  logging are handed to a separate process through a bounded queue. If GC is
  slow, frames are dropped; the scan is never late because of it.
- **The scan measures itself.** Period, jitter and overruns are in every
  telemetry frame and on the GC header chip. A scan that overruns its period
  repeatedly is a fault with a configured action, not a silent slowdown.

Input rate is bounded by the modules, not the scan. The 9208 delivers 100 Hz
today and the 9211s a few readings per second; a 200 Hz scan does not make
those fresher. Phase 0 measures what each module can really deliver.

### 4.2 Python on a real-time target

**The DAQmx binding is ctypes, not the `nidaqmx` package.** Measured on the
club's cRIO-9047 (NI Linux RT 11.6, Python 3.12.13, NI-DAQmx C runtime 26.5): the
`nidaqmx` Python package and numpy are not installed and the cRIO has no
internet, but the C library loads from Python as `ctypes.CDLL("libnidaqmx.so.1")`
and enumeration, task creation, reads and a digital-output write all worked. So
`controller/io/daqmx_c.py` binds just the functions the backend needs (declared
`argtypes` and `restype`, errors raised with their code and the driver's extended
text, constants taken from `NIDAQmx.h`), the controller stays standard-library
only on the target, and nothing has to be installed on the cRIO. Arrays are
ctypes arrays. DAQmx device names come from enumeration (`cRIO1` for the
chassis, `Mod1`..`Mod7` for the modules, each with a product type such as
`NI 9205 (DSUB)` and a slot), never from a prefix. A task that DAQmx cannot
reserve (-200022 was seen once on the relay module) is retried with back-off and
the module counts as failed meanwhile, so ARM is refused.

Python is not a hard real-time language. The design makes that acceptable
rather than pretending otherwise:

- The scan process runs at real-time priority, with memory locked and the
  cyclic garbage collector disabled after start-up.
- JSON encoding, sockets and file writes live in a second, normal-priority
  process, so they cannot hold the interpreter lock during a scan.
- Slow driver calls (the 9211 read) run in their own thread and only publish
  their latest value.
- Phase 0 has a measured acceptance test (see the plan). If Python cannot meet
  it, the scan loop is the one piece that would be rewritten in C++, behind the
  same I/O interface and the same protocol. GC and the scripts would not change.
- The dead-man in §6.3 covers the case where the controller stalls anyway.

**As built** (`controller/comms.py`, `controller/rt.py`, `controller/bench.py`):

- `--comms process` runs the TCP server (`link.py`) in a child started with
  `multiprocessing` (spawn). The scan keeps the stand, the scan loop, the I/O
  and the black box. Two one-way pipes carry pickled plain structures; JSON is
  encoded in the child. The scan never blocks on them: telemetry is latest-wins
  and counted when dropped, replies and events go in a bounded queue (2000), and
  a child that stops reading past it is killed and restarted. Why the
  scan-side cost is small, where each direct op runs, and the restart policy
  are in the header of `comms.py`. If the child dies the scan keeps running
  and writing outputs, the link-loss policy takes over because heartbeats stop,
  the death is logged (black box included), and the child is restarted after a
  back-off. The child exits when the parent does, however it ends. `process` is
  the default; `--comms thread` (or `CRIO_COMMS=thread`) keeps the old layout.
- On Linux the scan thread asks for `SCHED_FIFO` (`--rt-priority`, default 40:
  above all normal threads, below the 50 of the kernel's interrupt threads),
  calls `mlockall(MCL_CURRENT | MCL_FUTURE)`, and turns the cyclic GC off after
  a start-up collect and `gc.freeze()`. An explicit `gc.collect()` runs only
  while disarmed with no sequence running, at most every 30 s (`--gc-interval`),
  between scans; its duration is in telemetry. Each step logs success or the
  reason it failed and is reported in `hello.rt` and telemetry `scan.rt`.
  Elsewhere, and with `--no-rt`, these are reported no-ops. The real-time call
  is made after every other thread exists, so only the scan thread has the
  priority.
- **Unverified on the cRIO:** that `SCHED_FIFO` and `mlockall` are permitted
  for the user the controller runs as (they need root or `CAP_SYS_NICE` and
  an unlimited `RLIMIT_MEMLOCK`); that priority 40 is right next to NI's
  threads; the jitter itself (all numbers so far are from a Windows laptop,
  where none of the Linux steps apply); what `mlockall(MCL_FUTURE)` costs in RAM
  with the thread stacks locked; and the scan with a real `daqmx` backend.
  Task 0.6 measures these with `python -m controller.bench`.

### 4.3 The valve command gate

Every valve command, from any source, goes through one function. This is a port
of `StandController.commandValve` and keeps its rules:

- A command toward a valve's `safeState` is always accepted (provided it needs
  no valve power: see the next point).
- ARM is a physical relay that powers every output channel. While disarmed no
  command that would energize a coil is accepted, for any valve, whatever its
  `requiresArm` says (`requiresArm` and `requireArmToActuate` are read so old
  configs load, with one warning at activation; they cannot change the
  hardware). Commands that de-energize are always accepted. Disarming itself
  drops power, so every valve falls to its de-energized position and the
  controller says so. The controller drives the relay as an output of its own
  (`IOBackend.write_arm`), and the ABORT path can bypass ABORT and ownership but
  never this.
- ABORT drives every valve to its `abortState`: valves the abort sequence does not name immediately, valves it names on the sequence's own steps and timing (SCRIPTING 11). During ABORT only safe-direction commands are accepted.
- A valve owned by a running regulator cannot be commanded by anyone else.
- New: script `permit` rules (see SCRIPTING.md) can refuse a command with a
  stated reason.

Each valve records who commanded it last and when, as today. The source is one
of `operator`, `block:<id>`, `seq:<id>`, `rule:<name>`, `safety`, `abort`.

### 4.4 Blocks and scripts

There are two layers of control logic, on purpose.

**Blocks** are regulators built into the controller and tested with it. There is
one kind to start with, `BangBang`: a hysteresis band on one sensor driving one
valve, with a maximum pulse, a dwell, an optional vent, and a supervisory limit.
Tank pressurization, the GN2 COPV loop and the GOX purge loop are all instances
of it with different parameters. GC's bang-bang cards bind to blocks. Their
parameters are tunable from GC at any time, exactly as now.

**Scripts** are what the team writes: sequences, interlocks, trips and one-off
logic, in StandScript. They can command valves and blocks. They cannot bypass
the gate.

A script could express a bang-bang loop, and the language is checked against
that case. The regulators stay as blocks anyway because they are the code a
tank's pressure depends on, and a block has a test suite where a script has
whatever the author ran.

### 4.5 One engine for sequences

The existing autosequence JSON and its timeline editor stay. The controller
compiles a JSON sequence into the same form a StandScript sequence compiles to:
a step at `t` becomes "wait until sequence time `t`, then act", a gate becomes
`wait_until(...)` with its timeout, hold and fail action. So there is one
executor, one set of semantics for late steps and holds, and one place where
abort conditions are evaluated. A script can start a timeline sequence and a
timeline sequence can have a step that calls a script sequence.

## 5. The GC computer

### 5.1 What changes in `server/`

The HTTP API and the browser code are written against `StandController`. The
migration keeps that surface and puts a second implementation behind it:

| New module | Role |
|---|---|
| `server/crio/link.js` | TCP client: connect, reconnect, heartbeat, request/response, events |
| `server/crio/remote-stand.js` | `RemoteStandController`: same methods and `snapshot()` shape as `StandController`, each one a request to the cRIO; state comes from telemetry |
| `server/crio/program-store.js` | The scripts on disk, checking, upload, the in-sync hash |
| `server/crio/plant-server.js` | Serves the existing JS physics simulators to a locally spawned controller |

`RemoteStandController` is written against a list of nodes from the start, even
while that list has one entry, so that adding the vehicle later is a config
change and an adapter rather than a rewrite (§7).

`server/index.js` picks the implementation from the driver:

```bash
node server/index.js --driver=crio --crio-host=192.168.1.20   # the real stand
node server/index.js --driver=crio-sim                        # controller on this laptop, simulated plant
node server/index.js                                          # legacy simulator, until cutover
```

The legacy path (`simulator`, `stand`, `udp`, `serial`) keeps working on the
branch until cutover, so the branch can always run the stand as it is wired
today.

### 5.2 The simulator

`--driver=crio-sim` starts the real controller program on the laptop with the
`plant` I/O backend. That backend talks to `plant-server.js`, which wraps the
existing `simulator.js` and `sim-moe.js` physics unchanged: the controller sends
valve states and receives sensor values.

So the simulator exercises the actual controller, the actual script engine and
the actual protocol. Only the modules are fake. The emulated PANDA firmware
(`bb-firmware.js`) is no longer needed, because the thing it emulated is gone
and the regulator being tested is the real one.

The `replay` backend feeds a recorded CSV back in as sensor input. That lets a
trip or a gate be tested against a real hot-fire trace before it is trusted.

### 5.3 Config flow

`stand.json` stays the source of truth for valves, sensors, regulators,
sequences and safety policy. Wiring moves to a cRIO section of the hardware
file (module slots, channel maps, which output line drives which valve),
replacing `nidaq` and `panda`. The Channels tab edits it as it does now, with
cRIO output lines in place of PANDA DC1–16.

GC resolves the stand config, the wiring and the scripts into one bundle, hashes
it, and uploads it. The cRIO validates it again, stores it on its own disk and
activates it. From then on:

- The cRIO boots into its last activated bundle with every output safe and the
  stand disarmed. It does not need GC to come up.
- Every telemetry frame carries the active hash. GC shows **IN SYNC** or
  **DIFFERS** in the header. A screen whose labels do not match what the cRIO
  is running says so.
- When GC connects to a cRIO that is armed or mid-sequence, it adopts the
  cRIO's state and pushes nothing. Restarting the GC server during a test must
  not disturb the stand.

Activation rules match today's save rules: nothing can be activated while a
sequence is running; wiring changes need a disarm; `requireDisarmToEditConfig`
keeps its meaning. Details are in [PROTOCOL.md](PROTOCOL.md).

### 5.4 Screens

| Screen | Change |
|---|---|
| Header | One `CRIO` link chip with scan rate and jitter; a program chip showing the sync state. `NIDAQ` and `PANDA` chips go |
| Valve cards | Coil current and the energized state come from the feedback card. A feedback fault marks the valve |
| Control Grid, P&ID | Unchanged. The yellow "owned by a loop" state now comes from the gate's owner field for any block or script |
| Bang-bang cards | Same controls. The PUSH CONFIG echo handshake, board-PT tare and board-versus-DAQ divergence go, since the regulator reads the same transducer the screen does |
| Config > Autosequences | Unchanged editor. "Use Panda Autosequencer" goes; every sequence runs on the cRIO |
| Config > Channels | cRIO modules and output lines |
| **Scripts** (new) | Editor, checker output, upload, and an online view: running sequences with their current line, rule states, watched variables, tunable parameters |
| Startup window | A cRIO driver option with host and port |

### 5.5 Recording

Two recordings, for two purposes:

- **GC CSV**, as today: one file per test, operator-started, events in the same
  file, `.meta.json` sidecar. Fed from telemetry. Format unchanged, so existing
  plot scripts keep working.
- **cRIO black box**: every scan, every channel, every valve command and script
  event, written on the cRIO whenever the stand is armed. It does not depend on
  the link. GC lists and downloads these after a test.

## 6. Safety model

The existing model carries over: DISARMED / ARMED / ABORT, safe-direction
commands always allowed, ABORT latched (every valve to its `abortState`; the abort sequence only times the valves it names). What changes is where it is enforced and
what happens when a layer fails.

### 6.1 Layers, from the valve outward

| Layer | Fails safe when | Acts by |
|---|---|---|
| Wiring (§3.3) | power is removed | springs |
| Dead-man relay on valve power (§6.3) | the controller stops scanning | cutting valve power |
| E-stop and arm key | an operator acts | cutting valve power |
| cRIO safety phase | a trip condition is met | ABORT states, latched |
| cRIO link watchdog (§6.2) | GC goes quiet | the configured link-loss action |
| cRIO command gate | a command breaks an interlock | refusing it |
| GC | an operator slips | shift-to-actuate, PIN, read-only spectator |

### 6.2 Loss of the GC link

GC sends a heartbeat several times a second, unconditionally. As with the PANDA
today, GC stops sending it the moment it stops *hearing* the cRIO, so a one-way
failure cannot hold the watchdog open.

What the cRIO does on silence is a stand policy in the config, not a constant:

```json
"linkLoss": {
  "afterMs": 2000,
  "ifSequenceRunning": "finish",
  "then": "safe",
  "disarmAfterMs": 10000
}
```

The proposed default (built as `finish`; see PROTOCOL 6.3 for what it does
with regulators, hold points and a sequence that never ends): a running sequence is allowed to finish (a hot fire's
shutdown and purge are part of the sequence, and stopping halfway is worse than
completing it), regulators not owned by that sequence are stopped, and after
`disarmAfterMs` the stand is driven safe and disarmed. The alternatives are
`abort` immediately and `hold` indefinitely. **This default needs the team's
safety review before it is used on a pressurized stand.**

A clean GC shutdown (Ctrl+C) still safes the stand: GC sends SAFE ALL and
DISARM before it closes the link, because quitting on purpose is a statement of
intent and a crash is not.

### 6.3 The dead-man

The PANDA has its own watchdog that drops everything after 10 s of silence. The
cRIO needs the equivalent for the case where the controller program hangs,
crashes or the OS stalls with outputs energized.

The design is a hardware one: the scan toggles one digital output every cycle.
A missing-pulse relay (a watchdog relay) holds valve bus power on only while it
sees that square wave. A hung scan, a crashed process, a kernel panic and a
frozen output all look the same to it: no edges, power off, springs return.

What the output modules do on their own when the program dies must be measured,
not assumed (Phase 0). NI's software watchdog options are worth using if they
are available on the chosen controller, as an addition to the relay and not in
place of it.

### 6.4 What is deliberately unchanged

- Every interlock is enforced where the authority is. That was the server; it
  is now the cRIO. The browser is still only a view.
- ABORT is latched and clearing it leaves the stand disarmed.
- `abortAbove` and other trips can only stop, close or abort. They never open.
- Nothing but an operator starts or stops a GC recording.
- Escape is ABORT from every page.

## 7. More than one controller

Draco is one cRIO. The launch vehicle is not: its ground support equipment will
be on a cRIO, and the vehicle itself is run by the team's own avionics stack.
GC has to operate both at once, on the same screens. That is a later phase, but
it shapes three things that are built from the start.

### 7.1 Nodes

A **node** is a controller that owns a set of valves and sensors and enforces
its own safety on them. A stand config names its nodes, and every valve and
sensor belongs to exactly one:

```json
"nodes": [
  { "id": "gse",     "kind": "crio",     "host": "192.168.1.20" },
  { "id": "vehicle", "kind": "avionics", "host": "192.168.1.30" }
]
```

Draco's config has one node and never mentions it. MOE's will have two.

Rules that hold for any number of nodes:

- **One owner per valve.** A valve is commanded only through its own node, and
  that node's gate decides.
- **Each node is safe on its own.** Its trips, interlocks, link-loss policy and
  dead-man use its own sensors and outputs. No node's safety depends on another
  node or on GC being reachable.
- **GC is the only thing that sees everything.** It holds one link per node,
  merges their telemetry into the one snapshot the pages already use, and routes
  each command to the node that owns the target. Each node gets its own link
  chip and its own sync state.
- **ARM, DISARM, ABORT and SAFE ALL go to every node.** If one node aborts, GC
  aborts the others. Because that relay goes through GC, it is a convenience and
  not a safety layer; see §7.3.

### 7.2 The avionics stack as a node

The avionics is not a cRIO and may not run Python or speak JSON over TCP. GC
therefore talks to nodes through an adapter with one interface: connect, a
capability list, telemetry in, commands out.

| Adapter | Speaks | Capabilities |
|---|---|---|
| `crio` | [PROTOCOL.md](PROTOCOL.md) | everything in this document |
| `avionics` | whatever the avionics defines | declared by the adapter: at minimum valves and sensors; regulators, sequences and scripts only if the avionics has them |

The screens follow the capability list. A node that cannot run scripts shows no
script controls; a node with its own bang-bang shows a card bound to it.

If the avionics team can adopt PROTOCOL.md directly, the adapter is the `crio`
one and nothing else is needed. If the avionics runs Linux, the controller
program itself could run there with a different I/O backend. Both are decisions
for when the avionics design is known.

### 7.3 Logic that spans nodes

A hot fire or a launch countdown touches GSE valves and vehicle valves in one
timeline. A script runs on one node and can only see and command that node, so
something has to coordinate. The options:

| Option | How | Cost |
|---|---|---|
| **A. GC coordinates** | GC starts a sequence on each node at the same instant; each node runs its own half | Simple. Start is only as synchronized as the network. Cross-node conditions ("open the vehicle valve when the GSE pressure is up") cannot be expressed on a node |
| **B. One node leads** | The GSE cRIO has a direct link to the avionics (the umbilical) and reads and commands the vehicle's points through it. Cross-node sequences run on the cRIO | Survives a dead GC laptop. Needs a node-to-node link and a defined behaviour for when the umbilical separates |
| **C. Hardwired signals** | A small number of discrete lines between the nodes: abort, arm, a start strobe | Independent of all software. Carries only a few facts |

The recommendation is **C for abort always, B for sequencing if the avionics
link allows it, A as the starting point** because it needs nothing from the
avionics. An abort that must reach both nodes should not depend on GC or on
Ethernet.

This is recorded as an open decision. What is fixed now is only what keeps the
options open: node ids in the config and the protocol, one link per node in GC,
and scripts that are deployed per node.

## 8. Testing

| Level | What runs | Hardware |
|---|---|---|
| Controller unit tests (`crio/tests/`) | Gate, blocks, script checker and interpreter, sequence compiler, link-loss policy | none |
| GC unit tests (`npm test`) | `RemoteStandController`, link reconnect, program store, existing UI model tests | none |
| End to end, simulated | GC + local controller + JS plant, driven through the HTTP API | none |
| Replay | Controller against recorded hot-fire and waterflow CSVs | none |
| Bench | Real cRIO, real modules, valves with no pressure behind them | cRIO |
| Stand | Dry cycles, cold flow, then hot fire | stand |

The existing tests for `state.js`, `sequencer.js`, `gn2-press.js`,
`gox-purge.js`, `press-step.js` and `force-valves` describe behaviour that must
survive the move. They are the specification for the Python ports: each case is
carried across, and the JS original is deleted only when its counterpart passes.
