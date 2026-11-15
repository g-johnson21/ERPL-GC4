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
           "bundleHash":"3f9a…","armed":false,"aborted":false,
           "sequence":null,"uptimeS":8123,"time":1794700000.123}}
```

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

  `hb`, `hello` and `abort` are not capabilities: every node answers them.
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
| `arm` | `armed` | Changes permission only: arming lets `requiresArm` valves leave their safe state, disarming takes that away. Neither moves a valve |
| `abort` | `reason` | Always accepted |
| `abort.clear` | none | Leaves the stand disarmed |
| `valve.set` | `valve`, `state` | Through the command gate |
| `safe_all` | none | Always accepted |
| `block.set` | `id`, plus any of `enabled`, `setpoint`, `deadband`, `maxOpenMs`, `minIntervalMs`, `maxOpenSeconds`, `ventTrigger`, `ventAuto`, `sensor` | Regulator settings. Limits are enforced on the cRIO. Not `abortAbove` |
| `block.vent`, `block.abort` | `id` | The manual overrides on the bang-bang card |
| `seq.start` | `id` | A timeline sequence or a script sequence |
| `seq.stop` | `reason` | |
| `seq.proceed` | `token` | Answers a `hold_point`. The token names the specific hold, so a stale click cannot release a later one |
| `param.set` | `name`, `value` | A script parameter, within its declared limits |
| `rule.enable` | `name`, `enabled` | Disarmed only |
| `tare` | `sensors` or `kind`, `clear` | Same refusals as today: not during a sequence, not on a sensor a live regulator is using |
| `bundle.check` | `bundle` | Validate only. Returns diagnostics with file and line |
| `bundle.upload` | `bundle`, `hash` | Validate and store as staged |
| `bundle.activate` | `hash` | See §6 |
| `bundle.get` | none | The active bundle, so GC can recover what a cRIO is running |
| `log.list`, `log.fetch` | `name`, `offset`, `length` | Black-box files, read in chunks |
| `time.set` | `time` | Sets the cRIO wall clock if it has no better source. Disarmed only |
| `sim.set` | simulator arguments | Accepted only by the `plant` I/O backend |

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
 "rules":{"lox_tank_relief":{"enabled":true,"true":false}},
 "vars":{"count":0},"params":{"burn_time":8.0},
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

A telemetry frame from the `plant` I/O backend may also carry a `sim` object,
the simulator's hand valves and regulators (`manual`, `regulators`), which the
P&ID draws and `sim.set` works. Real I/O backends never send it, and a client
that does not know it ignores it.

For each valve, `amps` is the measured coil current, `energized` is that current
against the channel's threshold, and `fault` is set when the measured state has
disagreed with the commanded one for longer than the settling time.

A reading that is missing from `readings` has no valid value; `invalid` says
why where the module can tell. GC renders that as `––––`, as it does now for a
stale channel.

### 4.2 Other events

| `ev` | Fields | When |
|---|---|---|
| `log` | `t`, `level`, `message`, `src` | Every event-log line. GC writes these into the CSV `event` column |
| `state` | a full snapshot | On any change of arm, abort or sequence state, without waiting for the next telemetry frame. Also once, to that connection only, right after a successful `hello`, so GC adopts the stand's state at once |
| `hold` | `token`, `message`, `sequence` | A sequence reached a `hold_point` |
| `fault` | `unit`, `file`, `line`, `message`, `action` | A script or the controller faulted |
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

## 7. Versioning

`proto` is an integer. Adding an optional field or a new `op` does not change
it; both sides ignore fields they do not know and refuse operations they do not
know with an error. Changing the meaning of an existing field or operation
increments it.
