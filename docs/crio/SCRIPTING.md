# StandScript — PLC-style scripting for the cRIO

Status: **proposed**, branch `crio-migration`. Nothing here is built yet.

StandScript is how the team writes control logic for the stand without editing
the controller: sequences, interlocks, trips and one-off test logic. Scripts are
written on the GC computer, checked there, uploaded to the cRIO, and executed by
the cRIO every scan whether or not GC is still connected.

It reads like Python, in the same spirit as RevelCode and similar test-procedure
languages, and it runs like a PLC.

## 1. Design in brief

| Choice | Reason |
|---|---|
| **The syntax is a subset of Python** | Everyone on the team can read it, every editor highlights it, and Python's own parser (`ast`) parses it, so there is no hand-written parser to maintain |
| **It is never run as Python** | The controller walks the syntax tree with its own interpreter. No `exec`, no `eval`, no imports. A script can only do what this document lists |
| **It executes inside the scan cycle** | Each scan every rule runs once and every sequence advances as far as it can without waiting. Nothing a script does can block the scan |
| **Every valve command goes through the gate** | A script has an operator's authority, not more. ARM, ABORT, valve ownership and permissives all still apply |
| **Everything is checked before it is activated** | Unknown tags, unbounded loops and type errors are refused at upload, with a line number, not discovered at T+3 |

For people who know IEC 61131-3: a `@rule` is a cyclic task, a `@sequence` is a
sequential function chart, `ton` / `rising` / `falling` are the TON, R_TRIG and
F_TRIG blocks, and the built-in `BangBang` regulators are function blocks.

## 2. A first example

```python
# scripts/draco/hotfire.py

IGNITION_PC = 150          # psi. UPPER_CASE names are constants
burn_time = param(8.0, min=1, max=15, units="s")   # tunable from GC without re-uploading

@sequence(label="HOT FIRE", requires_arm=True, style="danger")
def hot_fire():
    with guard(PT4 < 900 and PT14 < 900, message="Tank overpressure"):
        log("Hot fire start")
        bb_ox.enable(setpoint=470)
        bb_fuel.enable(setpoint=450)
        wait(2.0)

        open(SV_LOXRUN)                       # ox lead
        if not wait_until(PT5 > 250, timeout=0.3, hold=0.1):
            run(safe_shutdown)
            return
        open(SV_FRUN)
        pulse(IGNITER, 1.0)

        if not wait_until(PT_CHAMBER > IGNITION_PC, timeout=1.0):
            log("No ignition")
            run(safe_shutdown)
            return

        wait(burn_time)
        run(safe_shutdown)

@sequence(label="Safe shutdown")
def safe_shutdown():
    close(SV_FRUN)
    close(SV_LOXRUN)
    bb_ox.disable()
    bb_fuel.disable()
    open(SV_LOXPURGE)
    open(SV_FPURGE)
    wait(5.0)
    close(SV_LOXPURGE)
    close(SV_FPURGE)
```

Tag names in this document are illustrative. The real ones come from the stand
config.

## 3. Names

Every valve, sensor and regulator in the stand config is a global name. An id
that is not a valid identifier has its hyphens turned into underscores:
`SV-LOXBB` is `SV_LOXBB`, `GN2-BUS-PT` is `GN2_BUS_PT`. The checker refuses a
config where two ids collide after that change.

| Kind | Reading it | Commanding it |
|---|---|---|
| Sensor | `PT4` is the current reading as a number. `valid(PT4)` is whether there is one. `rate(PT4)` is its slope per second, `avg(PT4, 0.5)` its mean over the last half second | none |
| Valve | `SV_LOXRUN.is_open`, `.is_closed`, `.owner`, `.time_in_state`, and from the current feedback card `.amps`, `.energized`, `.fault` | `open(v)`, `close(v)`, `pulse(v, seconds)` |
| Regulator | `bb_ox.enabled`, `.setpoint`, `.deadband`, `.active` | `bb_ox.enable(setpoint=..., deadband=...)`, `bb_ox.disable()`, `bb_ox.set(...)` |
| Sequence | `hot_fire.running` | `run(hot_fire)` from a sequence, `start(hot_fire)` from a rule |
| Stand | `armed`, `aborted`, `link_ok`, `scan_time` | `abort("reason")`, `safe_all()`, `log("text")`, `warn("text")` |

**A sensor with no valid reading never satisfies a comparison.** `PT4 > 250`
and `PT4 < 250` are both false while PT4 is dead. This is the rule gates follow
today and it is kept deliberately: a dead transducer must not wave a hot fire
through, and it must not be read as "pressure is low" either. Use `valid()` when
the difference matters.

**A script runs on one node and sees only that node's tags.** On a stand with
more than one controller (a GSE cRIO and the vehicle avionics), scripts are kept
and deployed per node, and the checker refuses a script that names another
node's valve or sensor. How logic that spans nodes is coordinated is an open
decision; see ARCHITECTURE §7.3.

## 4. Program units

A script file contains constants, parameters, variables, and any number of the
units below.

### 4.1 `@sequence` — do things in order

A sequence is a procedure that takes time. It is started by an operator from
the sidebar, by a keybind, by another sequence, or by a rule.

| Statement | Meaning |
|---|---|
| `wait(seconds)` | Continue after this long |
| `at(t)` | Continue when sequence time reaches T+`t`. Writes a timeline: `at(0.35); open(PB4)` |
| `wait_until(cond, timeout=None, hold=0)` | Continue when `cond` has been true for `hold` seconds. Returns `True`, or `False` if `timeout` ran out first |
| `hold_point("message")` | Stop and wait for an operator to press **Proceed** on GC. The sidebar shows the message |
| `run(other)` | Run another sequence to completion, inline |
| `return` | End this sequence |
| `with guard(cond, message=..., on_fail=...)` | While the block runs, check `cond` every scan. If it goes false, leave the block and do `on_fail` (default: stand-wide ABORT) |

Sequence options: `label`, `style`, `requires_arm`, `confirm`, `keybind`,
`hidden`, and `on_fault` (what to do if the sequence itself faults; default
ABORT). These match the fields of a JSON autosequence.

Timing follows the existing sequencer. Time is the cRIO's own clock. A step that
comes due during a late scan still fires, in order, on the next one. A blocking
wait holds the sequence clock, so `at()` times after it slip by the time waited,
and the sidebar shows HOLD.

Only one operator-started sequence runs at a time, as now. Sequences started by
`run()` are part of their caller.

`hold_point` is what turns the COPV Press Tool into a script:

```python
@sequence(label="COPV press", requires_arm=True)
def copv_press():
    open(GND_GN2_PRESS)
    for target in [500, 1500, 3000, 4500]:
        hold_point(f"Proceed to {target} psi?")
        gn2_press.enable(setpoint=target)
        if not wait_until(GN2_BUS_PT > target - gn2_press.deadband, timeout=120):
            gn2_press.disable()
            warn(f"Timed out short of {target} psi")
            return
```

### 4.2 `@rule` — true every scan

A rule runs from top to bottom once per scan and must finish within it. It has
no `wait`. This is ordinary PLC logic.

```python
@rule
def lox_tank_relief():
    if ton(PT4 > 1050, 0.2):          # over for 200 ms, not one noisy sample
        open(SV_LOXVENT)
        bb_ox.disable()
```

A rule that commands a valve every scan holds that valve: an operator can click
it shut, and the rule opens it again a scan later. That is what an interlock is.
The valve card shows the rule as its owner, so the reason is on the screen.

Rules can be marked `@rule(armed_only=True)` or `@rule(enabled=False)`, and can
be switched on and off from the Scripts page while disarmed.

### 4.3 `@when` — once, on an edge

```python
@when(TC3 > -150, hold=1.0, armed_only=True)
def gox_at_main_valve():
    warn("Dragon TC warm: GOX at the main valve")
```

Runs its body once each time the condition becomes true (after `hold`), and not
again until the condition has gone false in between.

### 4.4 `trip` — always-on abort conditions

```python
trip(PT4 > 1200, hold=0.05, message="LOX tank over 1200 psi")
trip(PT_CHAMBER > 650, when=hot_fire.running, message="Chamber overpressure")
```

A trip is evaluated in the scan's safety phase, before regulators and scripts.
Its only possible effect is a latched stand-wide ABORT. `abortAbove` on a
regulator and `abortConditions` on a JSON sequence become trips internally.

### 4.5 `permit` — refuse a command unless

```python
permit(SV_FRUN, to="open", when=SV_LOXRUN.is_open,
       message="Fuel run needs the LOX run open first")
permit(SV_LOXFILL, to="open", when=SV_LOXVENT.is_open,
       message="Open the LOX vent before filling")
```

A permissive is checked by the command gate for every source: operator, script
or sequence. A refused command reports the message. A permissive can never block
a command toward a valve's safe state; the checker refuses one that tries.

## 5. Values and state

| Thing | How | Lifetime |
|---|---|---|
| Constant | `MAX_PC = 650` at top level, upper case | fixed at upload |
| Parameter | `burn_time = param(8.0, min=1, max=15)` at top level | set from GC at any time within its limits; survives a reboot; every change is logged |
| Variable | `count = 0` at top level, lower case; assign inside a unit with `global count` | kept across scans; reset on activation; visible in the watch list |
| Local | assigned inside a unit | a rule's locals last one scan; a sequence's last as long as the sequence |

Types are numbers, booleans and valve states. Strings exist only as messages
for `log`, `warn`, `abort`, `hold_point` and the `message=` arguments, and may
be f-strings.

Built-in functions:

| Function | Meaning |
|---|---|
| `ton(cond, s)` | True once `cond` has been true for `s` seconds without a break |
| `tof(cond, s)` | Stays true for `s` seconds after `cond` goes false |
| `rising(cond)`, `falling(cond)` | True for one scan on the edge |
| `elapsed()` | Seconds since this sequence started, less holds |
| `rate(sensor)`, `avg(sensor, s)`, `valid(sensor)` | See §3 |
| `abs`, `min`, `max`, `clamp`, `round` | As expected |

`ton`, `tof`, `rising` and `falling` remember their state between scans. Each
place one is written in a script has its own memory, like a function block
instance in a PLC.

## 6. What is not in the language

The checker refuses each of these with a message:

- `import`, `class`, `lambda`, `try`, `del`, decorators other than the ones
  above, nested `def`, recursion
- attribute access on anything except the objects in §3
- `while` inside a rule. In a sequence each pass around a `while` loop takes one
  scan, so a loop cannot stall the controller
- `for` over anything except a literal list or `range()` with a constant bound
- lists, dicts and string operations as general-purpose data

One line is allowed and ignored, for editor autocomplete:

```python
from standscript import *
```

GC generates a `standscript.pyi` stub next to the scripts, listing the stand's
tags and the built-ins, so an editor underlines a misspelled valve before the
checker does.

## 7. How a script fails

| Failure | When | Effect |
|---|---|---|
| Check error (unknown tag, forbidden construct, bad argument) | at check or upload | The whole bundle is refused. The running program is untouched |
| Runtime fault (division by zero, a `param` out of range) | during a scan | The unit stops. A sequence does its `on_fault` (default ABORT). A rule is disabled and the stand ABORTs, because an interlock that has silently stopped is worse than a test that has stopped |
| Step budget exceeded (a unit did too much work in one scan) | during a scan | Same as a runtime fault |
| Command refused by the gate | during a scan | Logged with the reason. The script continues; `open()` and `close()` return whether the command was accepted |

Every fault is in the event log, the CSV and the black box, with the file, line
and the readings involved.

## 8. From file to stand

```
scripts/<stand>/*.py          tracked in git, edited in any editor or on the Scripts page
        │  check        runs the controller's checker on the laptop; errors with line numbers
        ▼
bundle = stand config + wiring + scripts, hashed
        │  upload       the cRIO checks it again against its own modules and stores it
        ▼
staged on the cRIO
        │  activate     refused while a sequence runs; needs a disarm if rules, trips,
        ▼               permissives, regulators or wiring changed
running, with its hash in every telemetry frame
```

A change to sequences only can be activated while armed, the same allowance
autosequence saves have today. Parameters do not need an upload at all.

Because the checker is the controller's own code, running on the laptop, there
is one definition of the language. The command line form is:

```bash
python -m controller.script check scripts/draco
```

## 9. Watching it run

The Scripts page shows, live from telemetry:

- each running sequence, the line it is on, what it is waiting for and for how
  long, and its guards
- each rule and trip, whether its condition is currently true, and when it last
  acted
- every top-level variable and parameter
- faults, with file and line

Valve cards and the P&ID show the owning rule, sequence or regulator on any
valve a script is holding.

## 10. Testing a script before it touches the stand

1. **Check** it. Catches names, structure and arguments.
2. **Run it in the simulator** (`--driver=crio-sim`). The real controller and
   script engine against the physics model, operated from the normal screens.
3. **Replay** a recorded test through it. For a trip or a gate threshold, this
   answers "would this have fired during the last hot fire, and when?"
4. **Dry-run on the stand**, unpressurized, watching the valves.

## 11. Relation to JSON autosequences

The timeline editor and its JSON format stay. Both forms run on the same engine
and can call each other.

| Use the timeline editor when | Use a script when |
|---|---|
| The sequence is a fixed list of timed valve actions | It needs branching, loops, hold points or computed values |
| People want to retime it by dragging | The logic is an interlock, a trip or a rule rather than a countdown |

A JSON sequence's steps map directly: `valve` to `open`/`close`, `bangbang` to
the regulator calls, `gate` to `wait_until` with its fail action, and
`abortConditions` to a `guard` around the whole sequence.
