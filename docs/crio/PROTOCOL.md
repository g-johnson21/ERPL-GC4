# GC ⇄ cRIO wire protocol

Status: **proposed**, branch `crio-migration`. Version 1 draft.

This replaces three existing links: the `daq_streamer.py` stdio stream, the
PANDA serial protocol (`HANDOVER_COMMS.md`) and the PANDA autosequence upload.

## 1. Transport

| Property | Value |
|---|---|
| Transport | One TCP connection, cRIO listens, GC connects. `TCP_NODELAY` on both ends |
| Framing | One JSON object per line, UTF-8, `\n` terminated. The same framing `daq_streamer.py` uses today |
| Default port | `7400` (configurable) |
| Network | The pad network only. The cRIO binds to its pad interface |
| Direction | Requests from GC, replies and events from the cRIO |

Newline-delimited JSON is chosen because it can be read in a terminal, logged
byte for byte, and implemented with the standard library on both sides. At a
50 Hz telemetry rate the volume is small for a wired LAN.

The cRIO never lets the socket slow the scan. Telemetry goes through a bounded
queue in a separate process; if GC is not reading fast enough, the oldest unsent
telemetry frames are dropped and counted. Replies and log events are never
dropped. A later version may move telemetry to UDP if the pad link turns out to
be lossy; nothing else would change.

## 2. Connection

```
GC   -> {"op":"hello","id":1,"args":{"proto":1,"role":"commander","client":"gc4","token":"..."}}
cRIO -> {"re":1,"ok":true,"result":{
           "proto":1,"controller":"0.1.0","stand":"Draco","node":"gse",
           "caps":["valves","feedback","blocks","sequences","scripts","bundle","blackbox","tare"],
           "bundleHash":"3f9a…","bundleSource":"active","armed":false,"aborted":false,
           "sequence":null,"uptimeS":8123,"time":1794700000.123}}
```

`result.rt` (optional, additive) reports the controller's real-time setup:
`{"sched":"fifo:40","mlock":"ok","gc":"manual (interval 30s)"}`, each value
`off: ...` or `failed: ...` with the reason when a step was not done. The same
object, plus `gcRuns`, `gcLastMs` and `gcMaxMs`, is `scan.rt` in telemetry, and
`link.comms` (`mode`, `pid`, `restarts`, `telemetryDropped`,
`reliableOverflows`) reports the comms side. GC may ignore all three.

- `proto` must match. A mismatch is refused with both versions named.
- `node` is which controller this is. A stand may have several (ARCHITECTURE
  §7); GC opens one connection to each and refuses a node whose id is not the
  one its config expects at that address.
- `caps` lists what this node can do. GC offers only those controls for it. A
  node that is not a cRIO, such as the vehicle avionics, may implement a subset
  of this protocol or be reached through an adapter that presents the same
  operations.
  The names, and what a node that lists one accepts:

  | Cap | Covers |
  |---|---|
  | `valves` | `valve.set`, `safe_all`, and `valves` in telemetry |
  | `arm` | `arm`, and `armed` in telemetry |
  | `sim` | `sim.set`, and the `sim` block in telemetry (plant backend only) |
  | `feedback` | `amps`, `energized` and `fault` per valve |
  | `blocks` | `block.set`, `block.vent`, `block.abort`, and `blocks` |
  | `sequences` | `seq.start`, `seq.stop`, `seq.proceed`, and `sequence` |
  | `scripts` | `param.set`, `rule.enable`, and `rules`, `vars`, `params` |
  | `bundle` | `bundle.*` |
  | `blackbox` | `log.list`, `log.fetch` |
  | `tare` | `tare`, and `tare` in telemetry |

  `hb`, `hello` and `abort` are not capabilities: every node answers them. (The
  controller as built also lists `abort`; GC reads it as "can be sent ABORT".)

  As built, a controller lists `valves`, `arm`, `abort`, `blocks` and `bundle`
  always, plus whatever its I/O backend and options give it:

  | Cap | Listed when |
  |---|---|
  | `tare` | the backend can zero channels (`plant`, `replay`) |
  | `feedback` | the backend measures coil current (`plant`) |
  | `sim` | `--io plant` |
  | `blackbox` | the controller was given `--log-dir` |

  `sequences` and `scripts` (Phase 3) are listed always: the engine is part of
  the controller. They are not optional, so GC can rely on them wherever it
  sees a controller of this version.
- `bundleSource` says where the configuration the controller is running came
  from: `"active"` or `"previous"` when it booted into one it had kept on disk
  (`--state-dir`; see 6.1), and `null` when it has only what GC has sent since.
- `role` is `commander` or `monitor`. **There is one commander.** A second
  commander is refused while the first one's heartbeat is alive. Monitors may
  only subscribe to telemetry and events.
- `token` is a shared secret from the stand config. It is there to stop the
  wrong laptop on the pad network commanding the stand by accident; it is not a
  defence against an attacker on that network.
- After `hello`, GC compares `bundleHash` with its own. If they differ and the
  stand is disarmed and idle, GC uploads. If the stand is armed or a sequence is
  running, GC adopts the cRIO's state, shows **DIFFERS**, and pushes nothing.

## 3. Requests and replies

```
GC   -> {"op":"valve.set","id":42,"src":"operator@station-1","args":{"valve":"SV-LOXRUN","state":"open"}}
cRIO -> {"re":42,"ok":true,"state":{…}}
cRIO -> {"re":42,"ok":false,"error":"SV-LOXRUN requires the stand to be ARMED"}
```

Every request has an `id`; the reply echoes it in `re`. `src` says who asked and
is written to the event log. A successful reply to anything that changes the
stand carries a fresh `state` snapshot, so GC keeps its existing rule that the
screen shows the true post-command state and never a prediction.

A request that gets no reply within its timeout has an unknown outcome. GC
reports that as such and takes the next telemetry frame as the truth.

### 3.1 Operations

| `op` | Arguments | Notes |
|---|---|---|
| `hello` | `proto`, `role`, `client`, `token` | First message on a connection |
| `hb` | none | Heartbeat. No reply. See §5 |
| `arm` | `armed` | Closes or opens the ARM relay, which powers every valve and igniter channel. Arming allows energizing commands; disarming drops power, so every valve falls to its de-energized position (each valve's `at` changes and its `src` is `disarm`), and one log line says so. While disarmed the gate refuses every command that would energize a coil, for every valve, with `stand is DISARMED - valve power is off` |
| `abort.clear` | none | Leaves the stand disarmed |
| `valve.set` | `valve`, `state` | Through the command gate |
| `safe_all` | none | Always accepted |
| `block.set` | `id`, plus any of `enabled`, `setpoint`, `deadband`, `maxOpenMs`, `minIntervalMs`, `maxOpenSeconds`, `ventTrigger`, `ventAuto`, `sensor` | Regulator settings. Limits are enforced on the cRIO. Not `abortAbove` |
| `block.vent`, `block.abort` | `id` | The manual overrides on the bang-bang card |
| `abort` | `reason` | Latches ABORT: regulators off, the running sequence halted, every valve the abort sequence does not name driven to its `abortState` at once, then the abort sequence (`safety.abortSequenceId`) started for the valves it names. With no abort sequence, or one that cannot start, every abort state is applied directly. Always accepted |
| `seq.start` | `id` | A timeline sequence (its autosequence id) or a script sequence (its function name). Refused: unknown id, another sequence running, `requiresArm` while disarmed, any sequence but the abort sequence during ABORT, or a GOX purge valve that cannot be closed |
| `seq.stop` | `reason` | Halts without safing |
| `seq.proceed` | `token` | Answers a `hold_point`. The token names the specific hold, so a stale click cannot release a later one: a token that is not the current hold's is refused with `stale token` |
| `seq.list` | none | `{sequences: [{id, name, label, style, requiresArm, confirm, keybind, hidden, abbrev, description, source: "timeline"\|"script", ...}]}`: every sequence the active bundle defines, hidden ones included |
| `param.set` | `name`, `value` | A script parameter, within its declared limits, at any time. Logged, and kept across a restart (`params.json` in the state directory) |
| `rule.enable` | `name`, `enabled` | A `@rule` or `@when`. Disarmed only. Enabling clears a fault |
| `tare` | `sensors` (a list of ids), `clear` | As built: zeroes each sensor against its current reading, or restores it with `clear`. Refused for a sensor a live regulator is steering on, for an unknown sensor, by a backend that cannot zero, and while a sequence is running. The reply carries `tared` and `skipped` (channels with no reading to zero against). `kind` is resolved to ids by GC, which reads the sensor table |
| `bundle.check` | `text` (the bundle as JSON text, as `bundle.activate`) | As built. Validate only, changes nothing. The reply is `ok: true` whenever the request could be read, with `valid`, `diagnostics`, `error` and, for a valid bundle, `summary` (`sequences`, `rules`, `trips`, `permits`, `params`, `vars`, `consts`, `names`, `timeline`). It runs the whole activation on a scratch stand, so it also reports what activation would refuse for reasons that are not about scripts |
| `bundle.upload` | `bundle`, `hash` | Validate and store as staged |
| `bundle.activate` | `hash` | See §6 |
| `bundle.get` | none | The active bundle, so GC can recover what a cRIO is running |
| `log.list` | none | Black-box files, newest first: `{files: [{name, bytes, mtime, open}]}`. `mtime` is epoch seconds, `open` is whether the file is being written |
| `log.fetch` | `name`, `offset`, `length` | One chunk of a black-box file: `{data, offset, bytes, eof}`. `bytes` is the file size now, `length` is capped at 256 KiB, and `data` is the chunk as latin-1 text, so a chunk boundary can never split a character (GC re-encodes it as latin-1 to get the exact bytes). Only names the controller itself made (`bb_*.csv`) are served. A missing file is `no such black-box file` |
| `time.set` | `time` | Sets the cRIO wall clock if it has no better source. Disarmed only |
| `sim.set` | simulator arguments | Accepted only by the `plant` I/O backend |
| `sim.feedback` | `valve`, `amps` | Plant backend only. Forces that valve's measured coil current to `amps`, or back to the simulated one with `amps: null`, to drill the feedback fault |

## 4. Events

Sent by the cRIO without being asked.

### 4.1 `telemetry`

At `telemetry.streamRateHz`. The scan runs faster; this is a sample of it.

```json
{"ev":"telemetry","seq":88213,"t":8123.456,"time":1794700000.123,
 "scan":{"hz":200,"periodMs":5.0,"jitterMs":0.21,"maxMs":1.9,"overruns":0},
 "bundleHash":"3f9a…","armed":true,
 "abort":{"active":false,"reason":null},
 "readings":{"PT4":468.2,"TC3":-290.1},
 "invalid":{"PT9":"open circuit"},
 "tare":{"PT4":0.0},
 "valves":{"SV-LOXBB":{"state":"closed","owner":"block:bb-ox","at":8120.2,"src":"block:bb-ox",
                       "amps":0.02,"energized":false,"fault":null}},
 "blocks":{"bb-ox":{"enabled":true,"active":true,"setpoint":470,"deadband":15,"phase":"holding"}},
 "sequence":{"id":"hot_fire","t":3.42,"line":18,"waiting":"wait_until PT5 > 250","hold":null},
 "rules":{"lox_tank_relief":{"kind":"rule","enabled":true,"true":false}},
 "vars":{"count":0},"params":{"burn_time":8.0},"faults":[],
 "link":{"hbAgeMs":140,"droppedFrames":0},
 "modules":{"Mod2":{"ok":true,"rateHz":100}}}
```

`t` is the cRIO's monotonic clock in seconds and is what orders events. `time`
is its wall clock. `seq` increases by one per frame, so GC can see drops.

A valve's `at` is on the same monotonic clock as `t`. GC puts it on its own
clock through the frame that carried it: wall time of the event is
`time - (t - at)`. Nothing else about the cRIO's wall clock is trusted.

The `scan` fields, measured over a window of the last two seconds of scans
(at least 100):

| Field | Meaning |
|---|---|
| `hz` | The configured scan rate |
| `periodMs` | Mean start-to-start interval |
| `jitterMs` | Mean absolute deviation of that interval from `1000 / hz` |
| `jitterMaxMs` | The largest single deviation in the window. Optional |
| `maxMs` | The longest scan's own work time in the window, from first phase to last |
| `overruns` | Scans since start whose work took longer than the period. Not windowed |

`tare` has an entry for every sensor the backend can zero, and the value is the
offset being subtracted (0 when untared: the key is what says the channel can be
zeroed). A sensor with no entry cannot be. GC puts it in the snapshot as
`sensors[id].tare`, with the same meaning as on the legacy stand.

`blackbox`, present when the controller has a log directory, is the logger's
status: `{file, rows, dropped, error}`. `file` is the file being written, or
`null` when the stand is not armed and the hold-off after disarming has passed.

A telemetry frame from the `plant` I/O backend may also carry a `sim` object,
the simulator's hand valves and regulators (`manual`, `regulators`), which the
P&ID draws and `sim.set` works. Real I/O backends never send it, and a client
that does not know it ignores it.

For each valve, `amps` is the measured coil current, `energized` is that current
against the channel's threshold, and `fault` is set when the measured state has
disagreed with the commanded one for longer than the settling time. All three are
present only when the backend measures current (cap `feedback`), and are checked
by the controller on every scan, connected or not. The threshold, the settling
time and whether a fault latches ABORT come from `stand.feedback` in the bundle
(`thresholdA` 0.1, `settleMs` 500, `trip` false by default). Whether the coil is
expected to be energized takes the valve's `normallyOpen` into account. GC turns
this into `valves[id].dc = {id: "DC<channel>", amps, energized, fault?}`, the
shape the pages already read for a PANDA channel.

The script blocks, as built (always present; empty when there is no program):

- `sequence`: `null` when nothing runs (the legacy `snapshot()` said `running:
  false`; GC reads `null` as that). Otherwise `{running: true, id, name, style,
  source ("script"\|"timeline"), t, startedAt, file, line, stack, waiting, hold,
  gates, guards, duration, step, steps, nextAt}`. `t` is sequence time: wall
  time since the start, less time the clock was held. `line` and `file` are the
  script statement it is on (`stand.json` and 0 for a timeline). `stack` is the
  `run()` nesting. `waiting` is what it is waiting for, as text (`wait 2 s`,
  `at T+3.50`, `wait_until PT5 > 250`, `hold_point: Proceed?`) or `null`. `hold`
  is `null`, or `{label, waited, timeout, kind: "gate"\|"point", token}` while the
  sequence clock is held by a blocking `wait_until` or timeline gate (`gate`) or
  by a `hold_point` (`point`, with the `token` for `seq.proceed`). `gates` is
  the number of non-blocking timeline gates still open. `guards` is
  `[{message, line, ok}]`. `duration`, `step`, `steps`, `nextAt` are for a
  timeline sequence only (`null` for a script): they are what the legacy
  sidebar showed. Everything `Sequencer.snapshot()` returned is here, under the
  same names where it had one.
- `rules`: one entry per `@rule`, `@when` and `trip`, keyed by the unit's name
  (a trip as `trip:<name>`, its name being `name=` or `<file>:<line>`):
  `{kind, enabled, true, lastAt, fault, file, line}`, plus `fired` for a `@when`
  or a trip. For a rule `true` means it acted (commanded, logged or started
  something) in its last scan; for a `@when` that its condition has held; for a
  trip that its condition is true.
- `vars` and `params`: current values of the top-level variables and
  parameters. Limits and units of a parameter are in `bundle.check`'s summary.
- `faults`: the last 50 faults `{unit, file, line, message, action, t}`; cleared
  by an activation.

A valve's `owner` is `block:<id>` while a regulator drives it, and `rule:<name>`
for a valve a rule commanded in this scan; a rule that commands a valve every
scan holds it.

A reading that is missing from `readings` has no valid value; `invalid` says
why where the module can tell. GC renders that as `––––`, as it does now for a
stale channel.

### 4.2 Other events

| `ev` | Fields | When |
|---|---|---|
| `log` | `t`, `level`, `message`, `src` | Every event-log line. GC writes these into the CSV `event` column |
| `state` | a full snapshot | On any change of arm, abort or sequence state, without waiting for the next telemetry frame. Also once, to that connection only, right after a successful `hello`, so GC adopts the stand's state at once |
| `sequence` | `status` (`start`, `complete`, `halted`, `fault`), `id`, `name`, `reason`, `source` | A sequence started or ended: the legacy `sequence-start` / `sequence-end`. A `state` event follows each change |
| `hold` | `token`, `message`, `sequence` | A sequence reached a `hold_point`. Not repeated: a client that connects later reads the token from `sequence.hold` in telemetry |
| `fault` | `unit`, `file`, `line`, `message`, `action` | A script faulted (a rule, a trip, a sequence or a permit). Also an `error` log line, so it is in the CSV and the black box |
| `bundle` | `hash`, `status` | Staged, activated or refused |

## 5. Heartbeat and link loss

- GC sends `hb` at 5 Hz from the moment it connects, **never gated on arm
  state or operator activity**.
- GC **stops sending `hb` when it has not received anything from the cRIO for
  1 s**, even though the socket is still writable. A one-way failure must hand
  the stand back to the cRIO's own watchdog.
- The cRIO measures `hb` age. Past `linkLoss.afterMs` it logs `GC LINK LOST`
  and applies the configured policy (ARCHITECTURE §6.2). The watchdog is armed
  from boot: a cRIO that has never had a commander behaves as link-lost, which
  for a disarmed, safe stand means nothing happens.
- Reconnecting does not re-arm, re-enable or resume anything. It is only a new
  commander.

These are the two rules the PANDA link has today, kept because both were learned
on hardware.

## 6. Bundles

A bundle is everything the cRIO needs in order to run the stand:

```json
{"stand": { …resolved stand.json… },
 "wiring": { …cRIO module and channel map… },
 "scripts": {"hotfire.py": "…source…", "interlocks.py": "…"},
 "meta": {"createdBy": "gc4", "createdAt": "…", "gitCommit": "…"}}
```

`hash` is SHA-256 over a canonical encoding of `stand`, `wiring` and `scripts`.

| Step | Allowed when | Effect |
|---|---|---|
| `bundle.check` | always | none |
| `bundle.upload` | always | stored as staged; the active bundle is untouched |
| `bundle.activate`, sequences changed only | no sequence running | taken in place |
| `bundle.activate`, anything else changed | no sequence running, and disarmed if wiring, rules, trips, permissives or regulator definitions changed (or always, with `requireDisarmToEditConfig`) | valves that still exist keep their state; regulators keep runtime settings; `*** CONFIG CHANGED WHILE ARMED ***` is logged if armed |

The cRIO keeps the active bundle and the previous one on disk. It boots into the
active bundle, safe and disarmed, without GC. If the active bundle fails to load
at boot it falls back to the previous one and says so in `hello`.

### 6.1 What is implemented so far

The table above is the target. As built in Phase 2:

- **`bundle.activate` and `bundle.check`, both with `{text}` (and, for activate,
  `hash`).** `text` is the bundle as JSON text and `hash` is the SHA-256 of
  exactly that text. The controller hashes the text it received and refuses a
  mismatch. Hashing the text avoids two languages having to agree on a canonical
  number format (so, as built, `hash` is not over a canonical encoding of the
  parts as the table above says). `bundle.upload` and `bundle.get` do not exist
  yet; there is no staged bundle.
- **The bundle holds `stand`, `scripts` and, for `--driver=crio`, `wiring`.** `stand` is what the
  controller acts on: its valves (with `normallyOpen`) and sensors, `safety`,
  `bangbang`, `gn2Press`, `goxPurge` (`{valve, sensor}`, when the node owns
  both), `feedback` (when the stand config has one), `scripts` (`{stepBudget, totalStepBudget}`,
  optional) and, from Phase 3, `autosequences`: the JSON timeline sequences run
  on the controller, so they are in the bundle and editing one changes the hash.
  Alerts, the P&ID and the UI are not in it. `scripts` is `{"name.py": "source"}`.
  Keep `stand` free of anything volatile (timestamps): the "may this be
  activated while armed" test compares it.
- **`wiring` is the `crio` section of the hardware file** (`--hardware-config`
  of `--driver=crio`; template `config/hardware-crio.example.json`), with its
  `_comment` keys dropped so a comment edit does not change the hash. It is
  present only for `--driver=crio`: `crio-sim` sends none (the plant is its
  wiring), and a bundle without one leaves the controller on the wiring it has
  (its `--hardware` file, or none). Shape:
  `{chassis, modules: [{id, role, product, slot|null, rateHz?, staleS?, rangeV?,
  excitationV?, bridgeOhms?, device?}], sensors: {id: {module|null, channel|null,
  ...metadata}}, valves: {id: {line|null, senseChannel|null, shuntOhms?}},
  armLine|null, deadmanLine|null}`. Roles are `relays` (NI-9476), `coilSense`
  (NI-9205), `pt` and `ptFast` (NI-9208), `tc` (NI-9211) and `lc` (NI-9237).
  Every assignment may be null; null is "not wired yet" and is accepted. A
  controller whose backend takes wiring (`--io daqmx`) checks it before
  activating: a duplicate relay or sense line, a channel the module does not
  have, a module id that is not in the list, two modules of one model with no
  slot to tell them apart once channels are assigned on them, and a few
  metadata errors refuse the whole bundle (`bundle.check` reports the same, as
  `error`). Backends that do not take wiring (`plant`, `replay`, `null`) ignore
  it. On activation the controller logs once what is unassigned (valves that can
  never be energized, sensors reading invalid, valves without coil sense, a
  missing `armLine` or `deadmanLine`). The wiring is part of what an activation
  while ARMED may not change, so a wiring edit needs a disarm; the controller
  rebuilds its module tasks only when the wiring really differs, so a bundle
  that changes only a script does not interrupt the inputs. Telemetry gains an
  additive `io: {modules: [{id, role, product, slot, device, state, detail,
  rateHz, reads, restarts}]}` from a backend that reports per-module state.
- **Scripts are checked on activation and the whole bundle is refused on any
  error.** The reply is `{ok: false, error, diagnostics: [{file, line, col,
  message, severity}]}`; warnings are in `diagnostics` too and do not refuse. The
  running program is untouched.
- **When a bundle may be activated.** Never while a sequence is running or the
  stand is in ABORT. While ARMED only if nothing but sequences changed: the
  autosequences, and the `@sequence` functions of the scripts (comments,
  formatting and sequence bodies; but not a constant, a variable, a parameter,
  a rule, a `@when`, a trip or a permit), and nothing in `stand` outside
  `autosequences`, and the wiring. Anything else needs a disarm. The test is a
  hash of exactly those non-sequence parts (the script's syntax tree, so
  reformatting does not count). An armed sequences-only activation touches no
  valve, regulator or ARM state, and logs `configuration ... activated WHILE
  ARMED`. GC shows `differs` for what it may not push, as before.
- **A controller started with `--state-dir DIR` keeps what it is given.** An
  activated bundle is written to `bundle.active.json` (the one before it is moved
  to `bundle.previous.json`), through a temporary file and a rename, with its
  hash. At boot the controller tries the active file, then the previous one,
  skipping a file whose hash does not match its text, and reports which it used
  in `hello.bundleSource`. A failed write is logged and not fatal: the bundle is
  running either way. There is no staged bundle yet. Without `--state-dir`
  (what `--driver=crio-sim` does, on purpose, so a simulator never boots into a
  stale configuration) a restarted controller has no bundle until GC sends one,
  and runs on the valve table its I/O backend describes.

### 6.2 Regulators

`block.set` takes the regulator's `id` and any of `enabled`, `setpoint`,
`deadband`, `maxOpenMs`, `minIntervalMs`, `maxOpenSeconds`, and, for a regulator
that has them, `sensor` and `overpressure`. A refused request changes nothing.
`abortAbove` is refused. `block.vent` and `block.abort` are not implemented:
they were PANDA overrides, and a stand-wide `abort` covers the second.

Each entry of `blocks` in telemetry carries `enabled`, `active` (its valve is
open), `phase` (`off`, `filling`, `dwell`, `holding`), `valve`, `value` (the
reading it regulates on), `enabledAt` and `openedAt` (monotonic, like a valve's
`at`), `dwellLeftMs`, `cycles`, `fault`, `abortAbove`, `trip`, and its settings.

The GOX purge regulator is the block `goxPurge`, created when the bundle's
`stand.goxPurge` names a valve and a sensor. `block.set` takes `enabled`,
`openAt`, `closeAt`, `maxOpenMs` and `dwellMs`; the band has no default, and
enabling is refused until it has been set, while the stand is not ARMED, and when
the sensor has no reading. Its frame in `blocks.goxPurge` has `enabled`,
`active`, `phase` (`off`, `purging`, `holding`), `valve`, `sensor`, `value`,
`enabledAt`, `openedAt`, `closedAt` (monotonic; `closedAt` is when the dwell
started), `dwellLeftMs`, `settings` (`null` until set), `lastOff`
(`{reason, at, src}`) and `fault`. It goes off on DISARM, on ABORT, when the
sensor loses its reading and when its valve is commanded closed by anyone else.
Starting a sequence turns it off first (and refuses the start if its valve
cannot be closed; the abort sequence is never refused), and it cannot be turned on
while a sequence runs (Phase 3). GC maps the legacy
`POST /api/gox-purge` body and snapshot onto it, so the GOX card is unchanged.

A valve's `owner` in telemetry is `block:<id>` while a regulator is driving it.
Any command that takes such a valve toward its safe state is accepted and turns
the regulator off; a command away from safe is refused.

### 6.3 Sequences and link loss

`seq.start` takes a timeline sequence or a script sequence by id. Both run on one
engine; see SCRIPTING.md section 11 for what a step means. When the GC link is
lost while a sequence runs, `safety.linkLoss.ifSequenceRunning` says what
happens: `finish` (default), `abort` or `stop`.

- `finish`: the sequence runs to its end. Regulators it started (through
  `enable()` or a `bangbang` step) keep regulating; every other regulator stops
  at `afterMs` as usual. When it ends, the rest of the policy applies: the
  remaining regulators stop, and the stand is driven safe and disarmed once
  `disarmAfterMs` has passed since the loss. A sequence that never ends cannot hold
  that off forever: `safety.linkLoss.finishMaxMs` (default 60000, measured from
  the moment the link was declared lost) is the cap; past it the sequence is
  stopped (`did not finish within N s of losing GC - stopped`) and the policy
  applies at once. The cap applies when `then` is `safe`. Also an exception is a sequence
  waiting at a `hold_point`: nobody can answer it with the link down, so it is
  stopped (not aborted) and the policy proceeds.
- `abort`: ABORT at `afterMs`.
- `stop`: the sequence is halted at `afterMs`, with nothing safed by that alone;
  the policy then applies as if none had been running.

## 7. Versioning

`proto` is an integer. Adding an optional field or a new `op` does not change
it; both sides ignore fields they do not know and refuse operations they do not
know with an error. Changing the meaning of an existing field or operation
increments it.
