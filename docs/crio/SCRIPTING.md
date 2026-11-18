# StandScript — PLC-style scripting for the cRIO

Status: **built** (branch `crio-migration`, Phase 3): the checker,
interpreter, sequence engine and the bundle path are in `crio/controller/script/`. Sections 1 to 11
are the language as designed; section 12 lists what was decided where they were silent, and where
the build differs from them. GC's side (program store, Scripts page, the `.pyi` stub, sequences and hold points on the existing screens) is built and described in sections 8 and 9.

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
        gn2Press.enable(setpoint=target)
        if not wait_until(GN2_BUS_PT > target - gn2Press.deadband, timeout=120):
            gn2Press.disable()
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
Its only possible effect is a latched stand-wide ABORT. A regulator's
`abortAbove` is checked in the same phase by the regulator itself, and a JSON
sequence's `abortConditions` are guards around that sequence (see §12).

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
        │  check        the controller's own checker: bundle.check on a connected controller,
        ▼               the local `python -m controller.script check` when none is connected
bundle = stand config (with its JSON autosequences) + scripts, hashed
        │  activate     bundle.activate, never into ABORT or a running sequence
        ▼
running on the cRIO, its hash in every telemetry frame
```

**Where the files live.** `scripts/<stand>/`, the stand name lowercased:
`scripts/draco/`, `scripts/moe/`. `--scripts=<dir>` on the command line, or
`meta.scriptsDir` in the stand config, names another folder. Only `*.py` in that
folder (not its subfolders) are scripts. GC reads them (`server/crio/program-store.js`),
puts them in the bundle as `scripts: {"name.py": source}` next to `stand`, and
watches the folder: an edit made in any editor is checked and synced after a
short quiet time, on the same rules as a change to the config. A save from the
Scripts page copies the old file to `scripts/<stand>/backups/` first (the newest 20
per file are kept; git-ignored, like `config/backups/`).

**What counts as taken.** A script or config change is not "applied" because it
was saved. GC offers the bundle and reports what the controller did with it:

| Controller's answer | GC shows |
|---|---|
| taken | in sync |
| refused: a script does not check, or a regulator is bad | `CONFIG DIFFERS` on the controller's link chip, the diagnostics on the Scripts page (one log line, not one per diagnostic), and the controller keeps its previous program. It is not offered again until the config or a script changes |
| not now: a sequence is running, the stand is in ABORT, or the stand is ARMED and the change is more than sequences | `CONFIG DIFFERS` with the reason. It goes in when the stand is idle and disarmed (for ARMED, GC offers it once; the controller takes a change to sequences alone and says "disarm first" to anything else) |

The Config page's save toast and the Scripts page say the same thing, so a save
that only reached the file reads as "saved, but not applied" with the reason.
A save is refused while a sequence runs, as a config save is.

**Editor stub.** GC writes `scripts/<stand>/standscript.pyi` (git-ignored): every
tag a script may name, the stand values and the built-ins, regenerated when the
config or a script changes, so an editor can underline a misspelled valve before
the checker does. It is never part of the bundle.

Because the checker is the controller's own code, running on the laptop, there
is one definition of the language. The command line form is:

```bash
cd crio
python -m controller.script check ../scripts/draco --config ../config/stand.json
```

It prints `file:line:col: error: message`, one per line, and exits 1 if there is any
error. `--json` prints the diagnostics and the program's summary instead.

**Running a sequence.** The sidebar lists the stand config's autosequences and the
script sequences the controller reports (`seq.list`), hidden ones left out. A
script sequence starts like any other: a held SHIFT, then the confirmation if it
asks for one; keybinds work on both kinds. The sidebar shows the running one with
its name, time, and what it waits for.

**Hold points and Proceed.** When the running sequence is at a `hold_point`, the
sidebar shows its message and a **PROCEED** button. The button carries the token
of the hold it was drawn for (`seq.proceed {token}`, from telemetry). A click that
arrives after that hold has ended releases nothing: the controller refuses a
token that is not the current hold's. Proceed moves the stand away from safe, so
it takes a held SHIFT, as starting a sequence does.

**Parameters** are edited on the Scripts page within their limits (`POST /api/params`
-> `param.set`) and need no upload.

**The COPV Press Tool.** On the cRIO drivers the tool's window is the front end of
the script sequence `copv_press` (MOE: `scripts/moe/example.py`). Its Proceed is
the hold point's Proceed, it shows the live GN2 bus reading, the step and target
the script publishes (the variables `copv_step`, `copv_steps` and `copv_target`),
and what the sequence waits for. The targets and the step timeout are script
parameters (`copv_target_1..3`, `copv_step_timeout`), so retargeting is a
parameter edit and not an upload. Stop halts the sequence, turns the GN2 loop off
and shuts GROUND GN2 PRESS; Vent does that and opens GN2 VENT; both are the safe
direction and take no SHIFT. Start and Proceed take SHIFT. On a legacy driver the
tool is the old press-step tool, unchanged.

## 9. Watching it run

The **Scripts** page (`/scripts.html`; cRIO drivers only) has its own tab in the
top nav, between Data and Config. The tab is added by GC when the connected driver
reports the `scripts` capability, so it is not in `stand.json`; on a legacy driver
it does not exist, and the page, opened by hand, says scripts need the cRIO driver.
The page has no control sidebar: it wants the whole window, and starting a sequence
or answering a hold point is the job of the Control Grid and P&ID. ABORT is Escape,
here as everywhere. It has three columns.

- **Files**, left: each file with a status dot (ok, warning, error) from the last
  check; **+ New** creates one.
- **Editor**, centre: line numbers, light syntax colour, Ctrl+S saves the file. The
  checker runs on what is typed, a moment after the last key, and the diagnostics
  under the editor are links to their lines (a link into a collapsed cell opens it).
  The line the running sequence is on is marked. Details below.
- **Online**, right, live from telemetry: whether the controller has this program
  (in sync / differs / refused, and why); the running sequence, its file and line,
  and what it waits for; each rule, `@when` and trip with whether its condition is
  true and a switch to enable or disable a rule (disarmed only; the controller
  decides); variables; parameters with an inline edit; faults with file and line,
  each a link to its line.

Valve cards and the P&ID show the owning rule, sequence or regulator on any valve
a script is holding.

### The editor

| Key | Does |
|---|---|
| `Ctrl+S` | Save the file (the controller then takes it as in section 8) |
| `Tab` / `Shift+Tab` | Indent / dedent one level (four spaces); on a selection of several lines, every line it touches |
| `Enter` | New line with the same indent; one level deeper after a line ending in `:`; one level shallower after `return`, `pass`, `break` or `continue` |
| `Backspace` | In a line's leading spaces, back to the previous indent stop instead of one space |
| `Ctrl+Space` | Open the completion list here |
| `Ctrl+Shift+Enter` | Start a new cell (see below) |
| `Ctrl+Z` / `Ctrl+Y` | Undo / redo. The editor keeps its own history, so it covers typing, indents, completions and collapsing a cell alike |

**Completion** opens as you type a name, and after a `.` on an object it knows. Up and
Down move, `Tab` or `Enter` accepts, typing narrows the list, and it closes on any
character that cannot be part of a name, on a click elsewhere, or when the caret
moves off the word. **It never uses Escape**: Escape is ABORT, and with the list open
it still aborts. The list offers what the checker would accept at that point:

- the built-ins (`open`, `close`, `pulse`, `wait`, `at`, `wait_until`, `hold_point`,
  `run`, `start`, `log`, `warn`, `abort`, `safe_all`, `valid`, `rate`, `avg`, `elapsed`,
  `abs`, `min`, `max`, `clamp`, `round`, `ton`, `tof`, `rising`, `falling`) where the unit allows
  them (`wait` and its kin only in a `@sequence`, `start` only in a `@rule` or `@when`,
  commands not inside a `trip` or `permit` condition), `guard` after `with`, `param`
  after `name =` at the top level, `trip` and `permit` at the start of a top-level
  line, the stand values `armed`, `aborted`, `link_ok`, `scan_time`, and the
  keywords the language has;
- every valve, sensor, regulator and JSON sequence of the stand, each with what it is
  and its real id (hyphens are underscores in a script: `SV_LOXV` is `SV-LOXV`);
- the scripts' own constants, parameters, variables and `@sequence` functions, from the
  controller's last check and from the text being typed (a name just typed is offered
  before the file is saved), and the locals of the unit you are in. A `@rule` or
  `@when` is not offered as a value; the checker refuses it;
- after a dot: a valve's `is_open`, `is_closed`, `owner`, `time_in_state`, `amps`,
  `energized`, `fault`; a regulator's `enabled`, `active`, `setpoint`, `deadband` (a
  GOX purge loop has no setpoint or deadband) and its methods `enable(`, `disable()`,
  `set(`; a sequence's `running`;
- inside a call, its keyword arguments (`setpoint=` in `bb_ox.enable(`, `label=` in
  `@sequence(`, `timeout=` in `wait_until(`).

Nothing is offered inside a comment or a string, except a name inside the braces of an
f-string.

**Cells.** A line `# %%` (optionally `# %% Title`) starts a new cell, the marker VS Code
and Jupytext use, so the file stays plain Python that any editor understands; to the
checker and the controller it is a comment. Text before the first marker is the first
cell. A file with no marker looks as it always did. The editor draws each cell as its
own block with a header bar carrying the title, and a chevron in the gutter collapses or
expands it (**Collapse all** and **Expand all** do every cell). **+ Cell** or
`Ctrl+Shift+Enter` inserts a marker: on a blank line it takes the line, otherwise it
goes on a new line after the caret's line, with the title selected for you to type over.
Cells are only a view: collapsing a cell hides its lines, never changes them, and a save
writes exactly the text of the file, markers included. Line numbers stay the real
ones, so diagnostics, the running-line marker and the checker's `file:line` all line
up; a diagnostic or the running line inside a collapsed cell is shown on its header.

**Scrolling.** The caret's line is kept in view with a margin of a few lines whenever it
moves (typing at the bottom, Enter, the arrow keys, accepting a completion, jumping to
a diagnostic), so a new line never sits behind the bottom edge.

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

## 12. As built: what the first draft left open

These are decisions made while building the controller side. Where one differs
from the text above, this section is right.

### Names and values

- **One namespace per bundle.** Every file's constants, variables, parameters and
  units share it with the stand's tags, regulators and JSON autosequences. Files
  are processed in name order, so a constant in `a.py` is visible in `b.py`. A
  JSON autosequence `seq-hotfire` is `seq_hotfire` (`run(seq_hotfire)`,
  `seq_hotfire.running`).
- **A tag that cannot be a name is skipped, not refused.** Two tags that collide
  after the hyphen change are a check error. A tag that is a StandScript built-in
  (a sensor called `log`) or not an identifier is only a warning: scripts cannot
  name it.
- **Types are numbers, booleans and None.** A dead sensor is None. Arithmetic on
  None is None; every comparison with a None operand is False, in every form
  (`==`, `!=`, `<`, `>`, `<=`, `>=`, and each link of a chain such as
  `10 <= PT1 <= 20`). `not (PT1 > 5)` is therefore True for a dead sensor; use
  `valid()`. Valve states are not first-class values; read `.is_open` or
  `.is_closed`. There is no `**`.
- **Valve attributes.** `.is_open` and `.is_closed` are the commanded state (the
  controller does not measure position). `.owner` is a boolean: a regulator or a
  rule is holding the valve. `.time_in_state` is seconds since it last moved.
  `.amps` and `.energized` are `None` without a feedback card; `.fault` is False.
- **Regulator attributes** are `.enabled`, `.active` and, on a bang-bang
  regulator, `.setpoint` and `.deadband`. Regulator settings are named in
  snake case: `setpoint`, `deadband`, `max_open_ms`, `min_interval_ms`,
  `max_open_seconds`, `overpressure`, and `sensor=<tag>` for the GN2 loop; the
  GOX purge loop takes `open_at`, `close_at`, `max_open_ms`, `dwell_ms`.
  `enable(...)`, `disable()` and `set(...)` are `block.set` and return whether it
  was accepted. `abortAbove` cannot be set from a script, as from anywhere.
- **Stand values.** `armed`, `aborted`, `link_ok` (the heartbeat is inside
  `linkLoss.afterMs`), `scan_time` (seconds since the previous scan began).
- **Messages** are text constants and f-strings (`{x}`, `{x:.1f}`, `{x:d}`; a
  width up to 3 digits). A dead value prints as `n/a`.
- **Limits.** A `for` is over a literal list (up to 64 constants) or
  `range()` of at most 1000 iterations. Every expression node and statement is
  a step. A unit gets 1000 steps per scan and all units together 2000
  (`stand.scripts.stepBudget` and `stand.scripts.totalStepBudget` override them);
  crossing either is a fault. Measured on a development laptop (CPython 3.13) a
  step costs about 0.4 us in expression-heavy code and up to about 1.2 us where
  commands and log lines dominate, so 2000 steps stay under about 25% of a 100 Hz
  scan. Those costs are not the cRIO's: re-measure there (MIGRATION_PLAN 0.6) and
  scale the defaults down in proportion.
- **`rate(sensor, window=0.5)`** is the slope between the oldest reading in the
  last `window` seconds and the newest; `avg(sensor, window)` the mean of the
  readings in it. Both are None if the sensor is dead now or the window has no
  data. The window must be a constant.

### Units

- **`@sequence` options** are those in 4.1 plus `abbrev` and `description` (the
  fields a JSON autosequence has). `on_fault` is `abort` (default), `stop` or
  `safe_all`. The sequence's id is its function name. A sequence takes no
  arguments.
- **Time in a sequence.** Sequence time starts at the start and does not run
  while the clock is held. **Only `wait_until` and `hold_point` hold the clock**
  (the draft said "a blocking wait"; `wait(s)` is ordinary time). `wait(d)` is
  due `d` after the previous `wait` / `at` was *due*, not after it fired, so a
  chain of waits does not drift with late scans; after anything else (a
  `wait_until`, a hold, a loop pass) it counts from the actual time. A nested
  `run()` starts its own time base at the moment it runs, so `at(0.1)` inside it
  means 0.1 s after `run()`, and `elapsed()` inside it counts from there.
- **`wait_until(cond, timeout=None, hold=0)`** may be a statement, an assignment
  (`ok = wait_until(...)`) or the test of an `if` (optionally under one `not`);
  nowhere else. `timeout=None` waits forever. The checker warns when a timeout
  is given and the result is ignored.
- **`while`** takes one scan per pass; a pass that ends takes a scan even if it
  waits for nothing. `break` and `continue` work in both loops.
- **`guard(cond, message=..., on_fail=...)`**: `cond` must hold on entry and every
  scan until the block ends, including while a `run()` inside the block waits.
  `on_fail` is `"abort"` (default; the abort message is the guard's message and
  the readings in it), `"stop"` (end the sequence, leave the valves),
  `"safe_all"`, `"continue"` (leave the block, go on after it), or the name of a
  sequence (stop this one and start that one in its place; if it cannot start,
  ABORT). A guard on a dead sensor fails (the comparison is False). The
  `abortConditions` of a JSON sequence keep the legacy rule that a dead sensor
  cannot trip them.
- **`@rule`** runs every scan in definition order; a `return` ends it for the
  scan. A rule's locals last one scan; top-level variables change only through
  `global`. `acted` (the `true` in telemetry) is set by any command, log or
  `start`.
- **`@when`** keeps its memory per unit and fires only on a false-to-true change
  it has *observed*. The first evaluation after activation, after `rule.enable`
  or after a re-arm (`armed_only` and a disarm) only records the state, so a
  condition that is already true when the program is activated never actuates
  anything. `rising` and `falling` are the same: their first evaluation records
  and never fires. An armed sequences-only activation keeps all of this memory.
  It runs its body like a rule.
- **`start(seq)`** is for rules and `@when`; it returns whether the sequence
  started. The refusal is logged once per 5 s, not every scan.
- **`trip(cond, hold=0, message=..., when=..., name=...)`**: evaluated every scan
  in the SAFETY phase, armed or not. It fires when `cond` (and `when`, if given)
  has been true for `hold`. A trip is unnamed unless `name=` says so; the default
  name is `<file>:<line>` and the abort source is `trip:<name>`. The abort
  message is the message and the readings of the sensors in the condition.
  A trip that faults aborts but is not disabled. `abortAbove` stays a regulator's
  own check in the same phase, and a JSON sequence's `abortConditions` are guards
  rather than trips: neither is rewritten into a `trip`.
- **`permit(valve, to=, when=, message=)`** is checked in `Stand.gate()` for a
  command that takes the valve to `to`, from every source except the abort path
  (the abort sequence's steps, the abort states, SAFE ALL, the `setValves` gate
  action): ABORT is not talked out of its own states. `when` may not contain
  `ton`, `tof`, `rising`, `falling` or `elapsed` (it is evaluated on demand, not
  every scan). A `when` that cannot be evaluated refuses the command and says so
  once.
- **Owner names.** A command's source is `seq:<id>`, `rule:<name>` (rules and
  `@when`), `trip:<name>`, `permit`. A valve a rule commanded in this scan shows
  `owner: "rule:<name>"`.
- **`pulse(v, s)`** opens the valve now and commands it closed after `s`
  seconds, whatever its safe state is; any other command to the valve in
  between cancels the close. It does not wait.
- **Command logging.** A sequence's refusals are logged each time, with
  `T+<t>`. A script `log()` in a sequence is a `sequence`-level line with the
  time prefix; in a rule it is `info`. `warn()` is `warn`.

### Faults

A runtime fault (division by zero, a `wait` of a negative or dead value, a step
budget, a clamp with inverted limits, an engine bug) is logged as
`*** SCRIPT FAULT ***` with file and line, goes out as a `fault` event and into
`faults` in telemetry. A rule is disabled and the stand ABORTs; re-enable it with
`rule.enable` while disarmed. A sequence ends and does its `on_fault`. A trip
faulting aborts. A permit faulting refuses the command. `rule.enable` is the only
way a faulted rule runs again, and a new activation resets them.

### Sequences

- **Starting.** Refused when another sequence is running, when `requires_arm`
  and the stand is disarmed, when the stand is in ABORT (the abort sequence
  excepted), and when the GOX purge valve cannot be closed. Starting turns the
  GOX purge loop off first. The first steps run in the scan the request arrived
  in.
- **The abort sequence** may be a script or a timeline sequence. Its steps move
  valves away from safe during ABORT (the legacy ABORT bypass), but never past a
  dead valve bus: while the stand is disarmed an energizing step is refused and
  logged like any other. It runs in the scan the ABORT happened in. A sequence
  that is running when ABORT happens is halted and not replayed.
  **Which valves the abort sequence owns.** Before it starts, ABORT drives every
  valve the abort sequence does NOT name to its `abortState`; the valves it names
  follow its own steps and timing. "Names" is decided from the checked program,
  never by running it: a timeline `valve` step's target, a gate's `failValves`,
  and whatever a `run` step or `failSequence` runs; in a script, the first
  argument of `open()`, `close()` and `pulse()` and whatever `run()` runs.
  `safeAll`, `abortStates` and regulator steps name nothing. Anything that cannot
  be resolved counts as naming nothing, so every valve is moved up front. If the
  abort sequence cannot start, every abort state is applied directly. While
  disarmed, abort states that need power do not happen (one log line).
- **JSON sequences** keep their semantics (array order, a late step fires on the
  next scan, blocking gates hold the clock, a later step on a valve drops a
  waiting gated command). A `bangbang` step's `enabled`, `setpoint`,
  `deadband`, `maxOpenMs`, `minIntervalMs` and `maxOpenSeconds` go to
  `block.set`; `*` means every tank regulator (not the GN2 loop). The PANDA-only
  keys `ventTrigger`, `ventAuto`, `vent` and `abort` are ignored with a warning.
  `usePandaAutosequencer` is ignored: every sequence runs here. A step
  `{"action": "run", "target": id}` runs another sequence (script or timeline)
  inline, and `failSequence` may name a script sequence. An `end` step halts the
  whole run, including a caller.
- **`hold_point`** gives the hold a token (`h1`, `h2`, ...) that GC sends back in
  `seq.proceed`; a stale one is refused. Stopping or ending a sequence makes its
  token stale.
- **Link loss** with a sequence running: PROTOCOL 6.3.

### Activation

A bundle may not be activated while a sequence runs. While armed, only
sequences may change: the hash that decides is over the stand config without
`autosequences`, the wiring and the syntax tree of everything in the scripts that
is not a `@sequence` function, leaving out what is inert: the `from standscript import *`
line and a module docstring (so a new file that holds only sequences is a sequences-only change). See PROTOCOL 6.1.

### What is not built

Cross-node scripts (ARCHITECTURE 7.3) and a per-valve feedback trip. Scripts and
autosequences go to every node alike until then. Replaying a recording through
a script trip works (`--io replay`; `tests/test_script_rules.py` does it) but there
is no tool that reports "would this have fired, and when" over a whole file.
