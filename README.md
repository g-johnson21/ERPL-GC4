# ERPL GC-4 — Ground Control

Local webserver ground control software for a collegiate liquid rocket test stand.
Valve and solenoid actuation, live instrumentation, bang-bang pressure control,
preset autosequences, and CSV data recording — all driven from one config file.

**Zero npm dependencies** for the simulator and the UDP driver — Node built-ins
only, so it runs on a laptop at the pad with no internet and no install step.
The serial-attached drivers (`serial`, `stand`) add `serialport`, and NI-DAQ
acquisition needs Python with `nidaqmx`.

On Windows, **double-click `Start GC-4.bat`**. A window opens to pick the
driver, the ports and the config file, shows you the command it is about to
run, and then starts the server and your browser. See
[The startup window](#the-startup-window).

From a terminal it is the same thing without the window:

```
node server/index.js
```

Then open <http://localhost:8080>. It starts in **simulator** mode with a
physics model of the Draco LOX/ethanol stand, tag for tag from its P&ID, so you
can exercise every screen, sequence and interlock before you ever touch
hardware. See [The simulator](#the-simulator).

GC-4 runs two stands: **Draco** (`config/stand.json`, the default) and **MOE**,
the LOX/IPA flight vehicle and its ground support equipment
(`config/moe.json`). Pick one under **Stand** in the startup window, or pass
`--config=config/moe.json`. See [The MOE stand](#the-moe-stand).

The control port asks for a **PIN** first. The shipped `stand.json` uses
`1234`; change it on the Config page's General tab before the address goes on
a whiteboard. See [Control PIN](#control-pin).

---

## Contents

- [Quick start](#quick-start)
- [The four pages](#the-four-pages)
- [The control sidebar](#the-control-sidebar)
- [Safety model](#safety-model) · [Shift to actuate](#shift-to-actuate)
- [Spectator view](#spectator-view)
- [Control PIN](#control-pin)
- [The simulator](#the-simulator)
- [The MOE stand](#the-moe-stand)
- [Customizing for your stand](#customizing-for-your-stand)
- [Connecting real hardware](#connecting-real-hardware)
- [Data recording](#data-recording)
- [Keyboard shortcuts](#keyboard-shortcuts)
- [Architecture](#architecture)
- [Testing](#testing)

---

## Quick start

Requires Node 18+ (developed on 22).

### The startup window

`Start GC-4.bat`, in this folder, is the whole startup procedure for anyone who
does not want to learn the flags. Double-click it and a window asks the four
questions that actually change between runs:

- **Driver** — the simulator, the real stand, or one device on its own. Picking
  one shows only the fields it needs: the PANDA serial port for `stand`, a host
  and port for `udp`, nothing at all for `simulator`.
- **Network** — the web port, whether other computers may act as operator
  stations, and whether the [spectator view](#spectator-view) is up.
- **Stand configuration** — which **stand** to run (Draco or MOE), and
  whether to override the [control PIN](#control-pin) for this run. Choosing
  a stand fills in its config file and, for the real hardware, its own wiring
  file; the config file box stays editable for anything else. The list is
  built from what is in `config/`: every config file that names a stand in
  `meta.standName` appears, paired with the `hardware*.json` whose `stand`
  matches it.
- **Open a browser** when the server is listening.

It shows the assembled command line before it runs, so the window is also how
you learn what to type when you would rather type it. Launching opens a normal
console with the startup banner and its addresses in it; `Ctrl+C` there shuts
down and drives every actuator safe, exactly as it does from a terminal. If the
server exits on the way up — a bad config, a board that is not there — the
window stays open with the reason.

Your choices are remembered in `config/launcher.settings.json` (untracked, and
never the PIN). The window is [tools/gc-launcher.ps1](tools/gc-launcher.ps1);
it builds a command line and nothing else, so anything it can start you can
start by hand.

### From a terminal

```bash
node server/index.js                    # simulator, port 8080
node server/index.js --port=9000        # different port
node server/index.js --driver=udp --host=192.168.1.50
node server/index.js --config=config/stand-b.json
node server/index.js --allow-remote-control # allow other computers to control
node server/index.js --no-spectator     # control port only
```

**GC control is local-only by default**, bound to `127.0.0.1`. Add
`--allow-remote-control` at startup to allow a second laptop or tablet to act
as an operator station. With npm, use `npm start -- --allow-remote-control`
(or `npm run stand -- --allow-remote-control` for hardware). Every station sees
identical state; the server is the single authority.

The spectator server remains accessible from other computers by default.
`--bind` (or `GC_BIND`, default `0.0.0.0`) selects its network interface and,
only with `--allow-remote-control`, the control server's interface too.
Neither `--bind` nor `GC_BIND` alone enables remote control.
Omit the flag (or use `--allow-remote-control=false`) to keep control local.

It also prints a second, clearly labelled address on the next port up. That one
is the [spectator view](#spectator-view): Data and P&ID pages, read-only, safe to hand
to whoever is watching — no PIN, and it lays itself out for a phone.

Try this to see the whole system work:

1. **ARM** (pinned to the top of the sidebar); one click, no confirmation. Anything that moves
   the stand away from safe wants SHIFT held; hold it for a moment first and
   watch which controls light up.
2. On the **P&ID**, shift-click **PB5** to fill the LOX tank from the dewar.
   The tank vent PB1 is open, as it must be for the dewar to push against it;
   watch LC4, the level bar and the tank thermocouples go cold. Close PB5.
3. **Start New Log File** in the header, name it, Enter. The indicator turns
   green and names the file.
4. Shift-click **PB1** and **PB3** to close the tank vents — with a vent open
   the press pulses just blow through it, and the tank stalls at a hundred psi
   or so. Then shift-enable both bang-bang controllers: the emulated board
   takes over, S1 and S2 turn yellow for as long as it has them, and the
   tanks come up to setpoint. Watch the
   board's PT and the DAQ's disagree slightly on the card; that divergence is
   modelled on purpose. The purge bus (PT32) only comes alive now: R1 is fed
   off the fuel leg.
5. **Shift-click HOT FIRE** — ox lead, fuel, 8 s burn, cutoff and purge. Stop
   the log when you have seen enough of the tail.

Press **ABORT** — or just **Escape** — at any point to see everything drive safe.
Then try the things nobody can do from a real console: click **B2** on the
drawing to drain the LOX tank, click **R1** to change the purge pressure, or
open **S3** with the compressor set to zero and watch the pneumatic valves fall
to their springs when the muscle bus runs out.

---

## The four pages

Each is a separate page, so you can pull them into separate browser windows
across separate monitors — grid on one screen, P&ID on another.

### Control Grid (`/`)

Every actuator as a button, grouped by system (Pressurization, Vent & Relief,
Runlines, Fill & Drain, Purge & Auxiliary). Each button shows its tag,
description, type, and live state. Interlocked valves are dimmed with a padlock
and a tooltip saying why. A compact readout strip across the top keeps every
sensor visible while you work the valves; toggle it off if you want the buttons
full-screen. The strip is ordered by sensor group and carries each group's
colour on the card edge, so the LOX channels read as a block and the fuel
channels as another. Every readout shows its rate of change.

**A valve click commands the valve. There is no confirmation dialog.** ARM is
the gate that makes actuators live, and once the stand is armed the operator is
working the valves — a modal between the click and the coil costs time exactly
when it is most expensive. The interlocks below still apply to every command;
what is gone is the second click, not the rule.

**Opening a valve takes a held SHIFT.** Closing it does not. See
[Shift to actuate](#shift-to-actuate).

**Hover a valve to see how long it has been where it is** — "OPEN for
2m 14s", who commanded it and when, and what a click would do. The card keeps
counting while the pointer rests on it, and the P&ID has the same card. The
clock restarts only when the valve actually changes position: SAFE ALL
re-commanding a valve that is already closed does not reset it.

**A valve a bang-bang loop owns is drawn yellow**, labelled BANG-BANG here and
BB on the P&ID, for exactly as long as the loop is live. It shows no open or
closed: the board is pulsing the coil and reports it only in a 1 Hz heartbeat,
so any position drawn from that would be a sampled guess presented as fact.
See [What the screen shows while the board regulates](#what-the-screen-shows-while-the-board-regulates).

### P&ID (`/pid.html`)

The same actuators laid out on a real piping and instrumentation diagram, drawn
with ISA symbols — bowtie valve bodies, solenoid coil boxes, pneumatic ball valve
actuators, regulator diaphragms, check valves, rupture disks, filters, vent
stacks, quick disconnects. Click any valve symbol to command it.

**Valves are labelled with their panel tag** — `S1`, `PB4` — not with the
GC-4 id. That is the number stencilled on the hardware and printed on the
control panel, so a symbol on the drawing matches a valve in front of you with
no translation step in between. The tag comes from `pid.tag` in `stand.json`;
the GC-4 id is one hover away, and it is still what the config, the CSV headers
and every error message use. A valve with no `pid.tag` falls back to its id
rather than going unlabelled.

Instruments render as ISA bubbles with dashed lead lines to their tap points.
**Each bubble takes its sensor group's colour** — LOX blue, fuel red,
thermocouples yellow, load cells purple — so the instrument types separate at a
glance without reading a single tag. Alarm state still repaints the bubble on
top of that: knowing a channel is a thermocouple matters less than knowing it
is in danger. Tanks show liquid level from their load cells.

**Lines draw bold when their section is pressurized.** Where a section has a
transducer, that is the reading: the GN2 supplies on PT1 and PT11, the tank
legs on PT2 and PT12, the tank outlets on PT4 and PT14, the run lines on PT5
and PT15, the purge bus on PT32 and the muscle bus on PT31, each against
`pid.pressurizedPsi` (50 psi by default). A section with no transducer bolds
while the valves feeding it are open instead. Flow dashes animate only for that
valve case, since a pressurized tank leg is not moving; the two injector legs
animate for propellant through the run valve *or* gas through the purge valve,
since both feed the same pipe. The engine grows an exhaust plume scaled to
chamber pressure.

**The drawing follows `Draco V4.02.pdf`**, the stand's own P&ID. Each GN2 bus
has its own two-bottle bank and filter — the LOX bus and the fuel bus are not
cross-connected. The purge manifold is regulated off the fuel GN2 leg through
R1, with its own relief and isolation valve, and enters each injector leg
*downstream* of the run valve, venturi and main check valve, through its own
check valve. Check valves (C1–C7), relief valves with their setpoints (RV1–RV5)
and the manual ball valves (B1–B6) are drawn where they sit on the stand, small,
unclickable and in a muted ink, so an operator can read the drawing against the
hardware without a second document open and still find the actuated valves
first. PB1, PB3, PB5 and PB6 are pneumatic ball
valves, not solenoids, and draw as such. The muscle bus ends in a flag reading
`PB1-PB6` rather than one green line to every actuator.

Every caption on the drawing carries a halo in the stage colour, so a tag on a
vertical run or a name along a header reads cleanly instead of being printed
through the pipe behind it. Off-drawing connectors are flags with the caption
inside, on their own fill.

Scroll to zoom, drag to pan, `0` to reset. The **padlock** button in the toolbar
freezes the view so a stray scroll or drag during a test cannot move the
diagram out from under you; the setting sticks across reloads.

**This page has no heading, and that is deliberate.** It carried
"P&ID / LOX / Ethanol Bi-Propellant Test Stand" and cost about 38 px that the
stage's `calc(100vh - header - padding)` never accounted for — so the page
scrolled by exactly the height of the heading, and the bottom of the drawing
sat under the fold. On a page whose whole point is one glance at the whole
stand, that is the worst 38 px on the screen. Nothing went with it: the drawing
carries its own **title block** — the Draco mark, the stand name and the fluid
summary, in the corner where a drawing puts them — and the page is already
named in the nav and the browser tab.

**It also runs full bleed sideways.** The schematic is fitted to the width of
its stage, so every pixel lost horizontally scales the whole drawing down —
and the sidebar's second column costs it about 290 px. The page gives up its
own left and right padding in exchange: the stage runs flush to the window edge
and up against the sidebar's border, which shifts the drawing left and hands
32 px of that back. It is not a full trade. `\` collapses the sidebar entirely
when the drawing is what matters.

### Data (`/data.html`)

Also available alongside P&ID in the [spectator view](#spectator-view), read-only, on
its own port.

**On a phone it becomes a list.** Below 760 px wide the column grid is replaced
by one column, group after group, that scrolls, and each card turns sideways:
name, tag and window extremes stacked on the left, the reading at 26 px under
them, the trace at a fixed size on the right, the range bar underneath. Group
headings stick to the top as the list scrolls, so a card is never on screen
without the column it belongs to. The header wraps into two rows — identity
and the theme toggle on the first, the link and stand-state chips on their
own row below — and the clock goes, because the phone has one. The Table view
drops the Group, Range, Channel and Status columns there (the value is already
coloured by status) and scrolls sideways for the rest. None of this is
spectator-specific: an operator's Data page in a narrow window gets the same
treatment.

**Every channel on one screen, with nothing to scroll.** Each sensor group gets
a full-height column, and the cards are sized so the longest column fills the
viewport exactly. During a test an operator reads this page at a glance, and a
channel one flick of a scroll wheel away is a channel nobody is watching.

That holds until a group has more channels than the screen has room for at a
readable card size — Draco's eight thermocouples need about 830 px of height,
so on a 1280x720 laptop this page now scrolls by roughly 160 px. It scrolls
rather than clipping: a channel you have to reach for is bad, and a channel
silently off the bottom edge of the screen that claims to show every channel is
much worse. Widen the window, or use the Table view, and it fits again.

Groups come from `sensorGroups` in the config, so the Draco stand reads as
**LOX**, **Fuel**, **Misc**, **Load Cells** and **Thermocouples** rather than
one undifferentiated wall of pressure transducers. **Misc** is the channels
that belong to no propellant leg — the muscle and purge buses, and chamber
pressure. Each column's colour runs down the left edge of its cards — blue for
LOX, red for fuel — and the venturi channels sit with the propellant run they
measure rather than in a category of their own. Alarm state repaints the rest of
the card's border but never that stripe: which system a channel belongs to does
not change because it went out of range.

**The bang-bang boards' own transducers are on this page too**, in their tank's
column, at the position their tag number earns them — `PT3` between `PT2` and
`PT4`, `PT13` between `PT12` and `PT14`. The column is ordered by plumbing
rather than by number, so they are inserted at their number without resorting
anything around them.

They are not DAQ channels and the card says so: a dashed border, and `board L` /
`board F` where a DAQ channel names its channel number. Three things follow from
that, all of them in the hover text — the reading arrives on the board heartbeat
rather than the DAQ stream, it is **not written to the recorded CSV**, and it
carries **no TARE button**, because that zero lives in the board's EEPROM and is
set from the [bang-bang card](#zeroing-the-boards-own-transducer) instead. A
stale heartbeat reads `––––`, not the last pressure the board sent: the board
keeps regulating after the link drops, so a held number is where the tank *was*.

Declare one with a `boardSensor` block on the controller that owns it — see
[Adding a sensor](#adding-a-sensor). Without it the page is exactly as it was,
and a stand whose driver has no board-side bang-bang shows nothing extra.

> They do **not** appear on the spectator port. The descriptor rides on the
> `bangbang` block, and that block is stripped from a spectator's config on
> purpose.

Each card carries, in this order:

- the **sensor's name**, the largest and boldest thing on it — that is what you
  scan for on a wall of twenty-seven cards;
- the **tag** and hardware channel below it, in monospace, to confirm what you
  found — and beside them the **window min and max**, so the peak a channel hit
  during the last ramp is on the face of the card rather than in a tooltip;
- the live value and its **rate of change** (`▲ 12.4 psi/min`), a least-squares
  slope over the last 3 s rather than a two-point difference, so a noisy
  transducer reports its trend instead of its jitter. Direction is carried by
  an arrow as well as a colour, and a slope inside 0.05 % of full scale per
  second reads as flat rather than flickering between ▲ and ▼ on a still tank;
- a sparkline over the selectable window (15/30/60/120 s) and a range bar.

**Pressure rates are quoted per minute, everything else per second.** What a PT's
slope is actually read for is tank decay during a leak check, and psi/s renders a
30 psi/min leak as `0.5` — a number that looks like noise beside a reading in the
hundreds. Thrust and chamber temperature are read during a burn, where a
per-minute figure would be meaningless, so they stay in units/s.

Switch to **Table** for the dense view — same groups, same order, plus Rate, Min
and Max columns. Below 1200 px the cards drop min/max rather than clip it to
nonsense; the Table view and the card tooltip still carry the exact figures.

#### Taring

Zeroing happens here, in both views:

- **TARE** on any channel zeroes it against its current reading.
- **TARE ALL** in a group header does the whole group at once — one button for
  every pressure transducer.
- A tared channel's button shows the offset it is applying (`−12.4`) instead of
  the word TARE, and grows a **✕** that clears it. Clicking TARE again re-zeroes
  at the current reading rather than stacking a second offset.

The buttons appear only on channels the hardware can actually zero, so a card
that has gone quiet offers none. On the Draco stand that is the NI cDAQ: the
zero is applied inside the acquisition sidecar, before the reading is converted,
which is why it survives on the raw trace and not just on screen. See
[The Draco stand](#the-draco-stand---driverstand).

Every tare is written to the event log and therefore into the CSV. It has to
be: every row after that line means something different from the rows before
it, and a trace read back months later has to show where that happened.

While any offset is applied, a **TARE _n_** chip sits in the shared header on
every page, listing the affected channels in its tooltip. Zeroing is done here,
but it changes what the readings mean on the Control Grid and the P&ID too, and
an operator on those screens is entitled to know.

There is deliberately no confirmation dialog. A tare is visible for as long as
it is applied, reversible in one click, and recorded — which is a better safety
property than a modal, and it does not cost a click every time a channel is
zeroed before a test. What a tare *is* refused for is covered in the
[safety model](#safety-model).

### PT alerts

Any PT reading outside its bounds raises an alert in a tray along the bottom
of the page: **minor** (yellow) past `warnLow`/`warnHigh`, **major** (red,
flashing, with a repeating tone) past `dangerLow`/`dangerHigh`. Each row names
the PT, its reading, the bound it crossed and how long it has been out. The
bang-bang boards' own transducers are watched too.

- **MUTE ALL** silences the tray and its tone on *every* operator station until
  someone unmutes it, and the mute is logged. A muted tray still shows one line
  counting what is active — muting silences the alarm, it does not blind you.
- **✕** on a row dismisses that alert on this station only. It comes back if it
  escalates from minor to major; **SHOW ALL** brings dismissed rows back.
- An alert clears after its PT has read in bounds for 1.5 s, so a transducer
  sitting on a threshold does not blink rows in and out.

**Valve alerts** share the same tray. Each is a rule — a valve, a state (open,
closed, or under bang-bang), a time limit, a level, and an optional message —
so "LOX Vent open longer than 2:00 is MAJOR: close before pressurizing" raises
exactly that once the vent has been open two minutes. The time is measured on
the server's clock from when the valve last changed position (or from when
bang-bang took it), so every station agrees. Several rules on the same valve and
state are one alert that escalates: a minor at 1:00 and a major at 5:00 show as
one row that turns red at five minutes. The alert clears the moment the valve
leaves that state.

The tray is a display, not an interlock — it moves nothing. The stand's trips
are `abortAbove` and sequence abort conditions. Bounds are set on the Config
page's **Alerts** tab; `alerts.enabled` and `alerts.sound` in the config turn
the tray and its tone off.

### Timers

**T** (or the stopwatch in the header) opens a new timer: a name, a
stopwatch or a countdown, and optionally one PT to watch. With a PT it is a
leak check — the card records the pressure when the clock starts and shows the
change since, and the average rate in psi/min. Timers can be paused, restarted
(which re-records the starting pressure) and dragged anywhere on screen. They
belong to this station: they survive moving between pages, but nothing about
them reaches the server, the CSV or another operator.

### Config (`/config.html`)

Four tabs:

- **Autosequences** — a timeline editor. Pick a sequence from the list on the
  left; the editor shows it three ways at once:

  - **Timeline.** One lane per actuator the sequence touches, time left to
    right. A valve's open window is a green bar from the step that opens it to
    the step that closes it, with its duration printed on it (red for igniters
    and momentary actuators, blue for a regulating bang-bang controller). Before
    a valve's first step its lane is dashed (it is wherever it was left); after
    its last step the state is drawn faintly to the edge, so a sequence that
    *ends* with something open is obvious. The **Milestones** lane carries log
    messages, SAFE ALL, ABORT STATES, ABORT and END, each with a guide line down
    through the lanes. SAFE ALL, ABORT STATES and the end of a momentary pulse
    change valves without a step of their own; they show as hollow diamonds.
    Anything after an END or ABORT step is hatched out, because it never runs.
    Hover anywhere to read every lane's state at that instant in the gutter.
  - **Script.** The same sequence as a countdown sheet: each time (`T+`) with
    the gap since the previous one, then what happens at it.
  - **Inspector.** Edits the selected step (time, gap from the previous step,
    action, target, command), several selected steps at once, the sequence's
    own settings (name, label, style, ARM, confirm, sidebar, Panda), or its
    abort conditions.

  Editing on the timeline:

  | Do | To |
  |---|---|
  | Drag a step | retime it. Snaps to the grid chosen in **SNAP**, and to other steps' times; hold **Alt** to drag freely |
  | Double-click a lane | add the obvious step there (the valve toggles, the controller turns on or off, a milestone) |
  | Drag across empty space, or Shift+click | select several steps; dragging any of them moves them all |
  | Drag a lane's grip (☰, left of its name) | reorder the lanes. The lane lifts and follows the pointer and the others step aside; the order is saved with the sequence |
  | **MOVE: RIPPLE** | moving a step carries every later step with it, keeping the gaps |
  | ← / → | nudge the selection by the snap step (Shift ×10) |
  | Del, Ctrl+D, Ctrl+Z / Ctrl+Y | delete, duplicate, undo / redo |
  | Ctrl+wheel, **ZOOM** | zoom the timeline |
  | ▶ **PREVIEW** (or Space) | sweep a playhead through in real time. Nothing is sent to the stand |

  **+ Step** adds a step at the pinned time (click empty space on the timeline
  to pin one), and **+ Actuator lane** adds a lane for a valve or controller the
  sequence does not use yet. Steps that validate but are probably mistakes get an
  amber outline and a note: a valve commanded to the state it is already in, a
  bang-bang step that changes nothing, an ARM-only valve in a sequence that
  does not require ARM, a step after END. While the stand is running the
  sequence being edited, an amber playhead follows it live. Esc is **not** an
  editor key: it is ABORT, on this page as on every other. The file stores
  absolute times, so what the sequencer executes is unchanged.
- **Scripts** — only on the cRIO drivers (`--driver=crio`, `--driver=crio-sim`).
  StandScript files from `scripts/<stand>/`: an editor with the checker's
  diagnostics, and a live view of the controller's running sequence, rules,
  trips, variables, parameters and faults. A script sequence appears in the
  sidebar beside the autosequences; one with a hold point shows its message and a
  PROCEED button (hold SHIFT). A saved script is applied only if the controller
  takes it: a refusal keeps the previous program and says why here and on the
  `CONFIG DIFFERS` chip. See `docs/crio/SCRIPTING.md`.
- **Alerts** — every PT in one table: major low, minor low, minor high, major
  high, blank for no bound, with the live reading coloured by what the bounds
  being typed would make of it. These are each sensor's own
  `warn*`/`danger*` fields, so they also colour its tile and card. A save that
  changes only these (Ctrl+S) goes straight through with no reload warning and
  applies live on every station — no page reloads, and nothing is re-pushed to
  the board. Bounds must nest (major low ≤ minor low < minor high ≤ major high).
  Below the PT table, **Valve alerts** lists the custom valve rules: **+ Add
  valve alert**, pick the valve and state, type the limit as `m:ss` or seconds,
  choose minor or major, and optionally a message. They live in
  `alerts.valves` and save live the same way.
- **General** — the settings that change most often: branding, accent colour,
  theme, grid density, loop and CSV rates, recording directory, ARM policy,
  the control-port [PIN](#control-pin).
- **Advanced (JSON)** — the raw file, for the P&ID layout and calibrations.

All three edit one draft; an *Unsaved changes* chip appears as soon as you touch
anything, and leaving the page warns you. The action bar stays pinned to the top
of the page, so **Validate** and **Save & Apply** (`Ctrl+S`) stay reachable no
matter how far down a long step list you have scrolled. Saving validates
server-side, writes a timestamped backup of the old file, then hot-reloads every
connected browser.

**Any section can be edited and saved while the stand is ARMED.** Retiming a
countdown, retuning a trip, fixing a mislabelled valve between attempts is
ordinary test-day work, and a disarm/rearm cycle mid-test has risks of its own.

Know what that means before you use it. Channels, calibrations, safety policy
and the P&ID describe the hardware, so changing them **changes what every
command already on screen means** — which coil a button fires, what a reading
is in engineering units, which symbol on the drawing is which valve. The server
takes the new file immediately: it keeps the states of valves that still exist,
drops those that do not, and re-pushes the bang-bang configuration to the board,
which is holding the old setpoints until it does.

Two things make it survivable rather than merely permitted:

- **Every station reloads.** A page builds its DOM from config exactly once, so
  a screen that keeps running after a structural change is showing labels that
  no longer match what they command. The save is compared section by section;
  if anything outside `autosequences` moved, every browser rebuilds — armed or
  not. Armed, it says so first and takes about three seconds, so it is not a
  surprise in the middle of a command. The stand stays armed across it; the
  server is the authority and valve states live there.
- **It is written down.** An armed structural save logs
  `*** CONFIG CHANGED WHILE ARMED *** <sections>` to the event log and the CSV.
  A trace read back months later has to show the moment its numbers changed
  meaning.

An autosequence-only save is still taken in place, with no reload — the
sequence list on every station updates where it stands.

Set `safety.requireDisarmToEditConfig: true` to put the old interlock back: only
`autosequences` may then move while armed, and anything else is refused with the
sections named until you disarm.

**Saving of any kind is refused while a sequence is running, and that is not
configurable.** The sequencer is mid-timeline against the config it started on,
executing valve ids and step times right now; swapping the file underneath it
would run the back half of a countdown against a stand the front half did not
describe. Arming is a state an operator sits in — a sequence is a thing in
motion.

---

## The control sidebar

The same sidebar mounts on both actuation pages, so switching views never means
re-learning a layout. Everything in it is generated from `stand.json`.

**It is two columns wide, because one column did not fit.** Stacked, ARM plus
two bang-bang cards plus the sequence list plus the log came to about 1520 px
against the ~850 px an operator station has, so on every screen in the shop the
sequences and the event log started below the fold. Starting a sequence, or
reading back what just happened, began with a scroll — which is a poor thing to
ask of the person working the valves.

So the bang-bang cards took a column of their own on the right, and the left
column carries the three things an operator reaches for, top to bottom in the
order they are used:

| Left column | Right column |
|---|---|
| ARM / DISARM / ABORT | Bang-bang pressure control |
| Autosequences, SAFE ALL ACTUATORS | |
| Event log | |

Neither column is over the fold on its own: about 775 px and 750 px on the
Draco stand. **Nothing an operator has to reach for is behind a scrollbar.**

That costs the content area roughly 290 px, so both columns narrow together
below 1400 px and again below 1100 px, and the P&ID page
[gives up its side padding](#pid-pidhtml) to claw some of it back. `\` still
collapses the whole sidebar.

**ARM, DISARM and ABORT are pinned to the top and do not scroll.** They used to
scroll off under the bang-bang cards, which made the ABORT button's position
depend on where someone had last left the scrollbar. The sidebar is still one
scroll container, so on a screen too short for even a single column both give at
once and the pin keeps working. Below ARM the log absorbs whatever height is
left over — twice what it had, now that the recording panel has moved to the
header and the bang-bang cards have moved out of its column.

### Link indicators

The header carries one chip per hardware device — `NIDAQ`, `PANDA`, or whatever
single device a simpler driver presents. Each reads **LIVE** while data is
arriving, and switches to **the time since the last frame** the moment it stops:
`PANDA 4.2s`, `NIDAQ 3m 08s`. A device that has never sent anything reads
`NO LINK`.

An age is the number that matters during a fault. "NO LINK" alone cannot tell a
cable knocked out two seconds ago from a board that never came up, and those
are different problems in different racks. The age keeps counting between
telemetry frames, and keeps counting after they stop.

`LINK LOST` is separate, and means the *browser* lost its stream from the
server. The device chips beside it are then a snapshot of what was true when
the stream died.

### Bang-bang pressure control

**The regulator runs on the PANDA board, not here.** GC-4 pushes configuration,
asks the board to start and stop, issues vent and abort overrides, and displays
what the board reports. It never commands the press valve.

That split is deliberate and safety-relevant: if the serial link, this server,
or the browser dies, the board keeps regulating with the last configuration it
accepted. A ground station that closed the loop itself would drop the press
valve on a disconnect — mid-fill, with a tank at setpoint and nobody watching.
It is also why a second loop in the browser is a hazard rather than a feature:
two controllers on one solenoid, reading two different transducers, with no
arbitration between them.

The wire protocol is documented in `HANDOVER_COMMS.md` §5 and implemented in
[bb-protocol.js](server/hal/bb-protocol.js).

#### Which half owns what

| Board (authoritative) | Ground station |
|---|---|
| The hysteresis loop | What setpoint and band to use |
| Setpoint, deadband | The `requiresArm` interlock |
| `wait_ms` dwell | The leak trip |
| `max_open_ms` pulse limit | The abort threshold |
| Auto-vent trigger | Display, logging, the enable handshake |
| **The actual valve state** | |

#### What the screen shows while the board regulates

While a controller is live, its press (and vent, if configured) valve is drawn
**yellow** on the Control Grid and the P&ID, and neither open nor closed. The
screen used to copy the heartbeat's press bit onto the valve icon, but that bit
arrives once a second and a pulse shorter than that never appears in it at all
— it drew an impression of the loop, not the valve. The bang-bang card still
reports what the board says (FILLING, press OPEN), labelled as the board's
account.

When the controller lets go, the press valve is recorded **closed**: every way
out of SUSTAIN (`b<side>0`, disarm, a latched abort) closes it on the board. The
vent is left as it was, since `b<side>0` leaves it untouched.

The three ground-station trips exist because the protocol has no equivalent for
them. They are **supervisory**: each can send `b<side>0` or `x<side>` — stop
regulating, or abort — and nothing else. They cannot open a valve, they cannot
hold one open, and if the link drops they simply stop being able to intervene
while the board carries on. That is the cost of putting the loop on the board,
and it is the right trade: a watchdog that fails silent beats a control loop
that fails open.

#### The panel

Edit several settings, then click **PUSH CONFIG** on that controller's
card to send them to Panda together. Setpoint, deadband, limits, auto-vent and predictive
shutoff stay as local pending changes until pushed; incoming telemetry does not
overwrite them. Rejected changes stay in the form for correction and retry.
Enable/disable, tare, manual vent and abort still act immediately. Pending
edits are local to this page and are discarded on navigation or reload.

| Setting | Runs on | What it does |
|---|---|---|
| **Setpoint** | board | Target pressure |
| **Deadband ±** | board | Board opens below `setpoint − deadband`, closes above `setpoint + deadband`. Sent to the board as the **full** band width, i.e. twice this |
| **Max pulse** (ms) | board | `max_open_ms`. One actuation holds the press valve open at most this long. `0` = no limit |
| **Dwell** (ms) | board | `wait_ms`, the board's minimum dwell between valve transitions. `0` = none |
| **Auto-vent at** | board | The `V` command's trigger. Pressure at which the board enters `AV` and vents. Empty = no vent config pushed |
| **Board may auto-vent** | board | Arms that trigger. Off by default — venting a tank is not something to start doing because a field was left unset |
| **Predictive valve shutoff** | board | `e<side><0/1>`. The board closes the press valve on the predicted overshoot rather than at the band edge. Off by default; **requires ARM** — see below |
| **Leak trip** (s) | ground | The board reporting its press valve open this long without reaching setpoint tells the board to stop. `0` = no trip |

`VENT` is a manual override (`v<side>`), independent of auto-vent and accepted
by the board in any state. `ABORT SIDE` (`x<side>`) is **latched on the board**:
nothing in the protocol clears it, so recovery needs a disarm/rearm or a power
cycle. The card says so before you click it.

##### The abort threshold is not on this panel

`abortAbove` **is still a live trip** — every control tick, against both the
board's transducer and the DAQ's, latching a stand-wide ABORT and aborting the
side. It is simply not a control here. It is set in `stand.json`, `/api/controller`
refuses it, and an autosequence `bangbang` step cannot touch it either.

The reason is what a panel implies. Everything else in *Limits & trips* is
either enforced by the board or a supervisory limit that only ever **stops**
the regulator; the abort threshold is the one setting on the card that latches
the whole stand. Sitting in a grid of board settings, it read as though the
board were holding it, and the board holds no such thing — the protocol has no
abort threshold at all, so if the serial link drops this trip stops being able
to intervene while the board carries on regulating. A number with that much
authority and that much dependence on the link is not a knob to retune between
attempts.

The collapsed summary row still reports it (`abort 1200 psi`), because a trip
that can abort a test has to be readable at a glance even when it cannot be
edited.

The other values in `stand.json` are the *starting* values: once the server is
running those are runtime settings, and an edit survives a config hot-reload
rather than being overwritten by the file. `abortAbove` is the exception — with
no runtime path left, it comes from the file on every reload, so editing
`stand.json` is what changes it. Every change is written to the event log and
the CSV. Rules enforced server-side, which refuse an edit rather than
half-apply it:

- **Max pulse must be shorter than the leak trip.** Otherwise the trip fires
  first and drops the controller instead of limiting the pulse.
- **Auto-vent needs a trigger pressure.** Arming it with nowhere to vent at is
  refused.
- **A pulse or dwell may never delay a CLOSE.** Enforced in the emulated
  firmware; on real hardware it is a **property to verify** — see *Unverified
  against hardware* below.

#### What the card shows

**Each card carries its tank's colour down its left edge** — LOX blue, fuel
red — the same 3 px stripe a sensor card, a readout tile and a P&ID bubble in
that group already carry. It comes from the group of the DAQ channel the
controller is compared against, so it needs no configuration of its own. The
two cards are otherwise identical panels stacked one above the other, offering
VENT and ABORT SIDE, where acting on the wrong one is the whole failure; the
colour separates them before the name has been read.

The big number is **the board's own transducer** — the one the loop is actually
regulating against. The line beneath it is the DAQ's reading of the same tank
and the gap between them. Two sensors on one tank can legitimately disagree,
and a quiet disagreement is worth seeing before it matters rather than after.

The badge reports the board's state machine: `OFF`, `SUSTAIN`, `AUTO-VENT`,
`ABORT`, plus `FILLING` whenever the board says its press valve is open. Three
badges mean *the screen is not current*, which reads very differently from a
loop that is off:

- **CONFIRMING** — config pushed, waiting for the board's `CFG_PUSH` echo. The
  enable is not sent until it arrives: enabling on a setpoint the board has not
  confirmed regulates to the wrong pressure.
- **STARTING** — confirmed, waiting for the board to report `SUS`.
- **NO LINK** — no heartbeat. The board is probably still regulating, because
  the loop lives there; we have merely stopped being told about it.

While a side is live, **manual commands to its valves are refused**, with the
controller named in the error. Taring its sensor is refused too.

Autosequence `bangbang` steps can set the same fields, plus `vent` and `abort`.
The panel and the steps stay in step on purpose, in both directions: a step can
set anything an operator can dial in by hand, and nothing they cannot. So a
step cannot set `abortAbove` either — a countdown that moved the stand-wide
abort threshold on its way past would be the least visible way to do it. They
deliberately **cannot** tare the board's transducer either — see below.

#### Zeroing the board's own transducer

The **TARE** chip on the line that reads `board PT → SV-LOXBB` zeroes the
transducer *the regulator runs on*. That is a different sensor from the DAQ
channel shown under it, and from everything the [Data page tares](#taring): the
board owns it, the board's loop acts on it, and the board keeps the offset in
its own EEPROM — so it survives a board reset and a GC restart, and GC never
re-asserts one at startup. Once an offset is applied the chip carries it
(`−12.4`) and grows a **✕** that clears just that side.

> **A live side refuses to be zeroed.** Telling the loop its tank is at ambient
> when it is at 450 psi makes the board press to setpoint on top of the 450
> already in there — it has no other way to know. The control is unavailable
> while that side is regulating, and the server refuses it regardless of what
> the browser thinks. A running sequence blocks it too, for the same reason a
> DAQ tare is blocked then.

On the wire (`bb-protocol.js`):

| Command | Effect |
|---|---|
| `TL` / `TF` | Zero that side against its current reading |
| `Tz` | Clear **both** channels |
| `T0,<psi>` / `T1,<psi>` | Set one channel's offset explicitly |

Two spellings for the same two channels — `L`/`F` by side, `0`/`1` by number —
so the decoder reaches the `T` family *before* the side lookup every other
command starts with, or `Tz` and `T0,` are rejected on their `z` and `0`.

The per-side ✕ sends `T0,0` rather than `Tz`: clearing the fuel side's zero
because someone re-did the LOX side is not what that button says it does.

The board answers `EVT:…:PT_TARE:…` on success and `PT_ERROR:no_data` /
`PT_ERROR:parse` on failure. `PT_ERROR` is routed away from the bang-bang
error path — a refused tare is not a rejected regulator command, and painting
it onto whichever controller was mid-handshake sends the operator to the wrong
panel.

#### Predictive valve shutoff

The switch at the bottom of *Limits & trips* asks the board to close the press
valve early, on where the pressure is **headed** rather than where it is, so the
rise after the valve shuts lands inside the band instead of above it. It runs
entirely on the board; GC only turns it on and off.

> **Enabling it requires the stand ARMED.** The board refuses `e<side>1`
> otherwise, and the refusal would arrive as a `BB_ERROR` line seconds later —
> after the operator had already watched the switch move. So the server refuses
> it first, and the control is unavailable while disarmed. **Turning it off is
> never gated**: not on ARM, not on the loop being live, not on a running
> sequence. The safe direction never is.

A disarm turns it off explicitly rather than assuming the board did. The
firmware almost certainly clears it with the arm latch, but "almost certainly"
would leave GC displaying a setting it can neither verify nor restore —
`e<side>1` is refused once disarmed, so that is the last moment the board can be
put into a state the ground station knows. Re-arming does **not** bring it back:
a regulation change that reappeared as a side effect of arming is exactly the
kind of surprise this panel exists to avoid.

**It is write-only.** There is no `B` field for it and no `CFG_PUSH` echo key,
so unlike the setpoint and the deadband the board's actual setting cannot be
read back. What the card shows is what GC last commanded, and nothing stronger.

`predictive: true` in a `stand.json` controller is a power-on *preference*, not
a guarantee — it seeds the switch, and the command still goes out only when the
operator flips it with the stand armed.

#### Unverified against hardware

These could not be resolved from `HANDOVER_COMMS.md` alone, and are called out
in the code where they bite. **Check them against firmware before a hot fire.**

- **`wait_ms` may delay a CLOSE.** GC-4's old limit never could. The board's is
  documented as a dwell between *any* valve transitions. A dwell that can hold
  a press valve open past setpoint is a materially different safety property.
- **The vent solenoid mapping.** `ventValve` ships unset. Two things are open:
  whether the board's BB vent is the GN2 vent at all (`hardware.json` marks
  DC3/DC4 as pushbutton channels while the BB press valves are solenoids), and
  whether the heartbeat's `vent01` bit reports coil state or flow state. These
  vents are normally-open, so the two readings are opposites — setting it now
  makes the board's "not venting" reopen a vent the operator just closed.
- **`rho`** is sent in the `M` command but has no `CFG_PUSH` echo key, so the
  density the board is using cannot be verified from the ground.
- **Abort recovery.** Assumed to need a power cycle or a disarm/rearm.
- **The `PT_TARE` detail format.** The firmware confirms a tare with
  `EVT:…:PT_TARE:…` but the payload's shape is not documented. The parser
  accepts `k=v` pairs and bare comma-separated numbers in channel order, and
  returns nothing rather than guessing when it recognises neither. Nothing
  depends on it succeeding — the offset GC shows is the one it commanded, and
  a parsed confirmation only upgrades that to what the board reported. Check a
  real line against `parsePtTare` before trusting the confirmed values.
- **Every `mdot*` echo key.** GC-4 never sends the `M` command — nothing in
  `stand.json` configures mass-flow scheduling — so no echo for it has been
  seen. Given the vent keys turned out wrong (below), expect these to be too,
  and watch the log for an "unrecognised key" warning the first time one is
  pushed.

#### Verified against hardware, 2026-08-27

Two corrections the board itself supplied, both now in the code and noted in
`HANDOVER_COMMS.md` §5.5:

- **The vent echo keys are `avTrig`/`avAuto`**, not the `ventTrig`/`ventAuto`
  the handover doc documents. The documented spellings are kept as aliases.
- **The echo is per command, not a full config dump.** A `B` followed by a `V`
  produces two `CFG_PUSH` lines, each carrying only its own fields, so no
  single line is the board's complete configuration and the host accumulates
  them. The emulated firmware does the same, so the simulator exercises the
  accumulation rather than skipping it.

Both surfaced because unrecognised `CFG_PUSH` keys are logged rather than
dropped. Without that warning, auto-vent would simply never have shown as
confirmed and nothing would have said why.

---

## Spectator view

A test draws a crowd. The rest of the team wants to see chamber pressure, and
handing them the control URL works right up until someone leans on a trackpad.

So spectators get their own port — **one above the control port** by default,
printed in the banner under its own heading:

```
  Local      http://localhost:8080
  Control    local-only (use --allow-remote-control for network access)
  ----------------------------------------------------------
  Spectator  read-only Data and P&ID — safe to share
             http://localhost:8081
             http://10.33.186.144:8081
```

That second address serves the Data page and nothing else: every channel, live,
at the same rate the operator sees, with a **SPECTATOR · VIEW ONLY** badge where
the recording control sits on an operator station. It is built to be opened on
a phone — the address gets texted around a test site — and the Data page
[lays itself out for one](#data-datahtml).

### What makes it read-only

Not hidden buttons. A hidden button is a suggestion, and anyone who opens
devtools or types a URL is past it. `server/spectator.js` is a **separate HTTP
server with no mutating routes at all**:

| | Control port | Spectator port |
|---|---|---|
| `POST` / `PUT` / anything but `GET` | routed | **403, before the path is read** |
| `/api/state` `/api/history` `/api/stream` | yes | yes — the same broadcast, same frame |
| `/api/config` | the whole stand | trimmed: sensors, drawing metadata and branding |
| `/api/events` | the event log | empty |
| `/api/record/list` · `/api/record/download/…` | yes | 404 |
| `/pid.html` | interactive P&ID | live read-only P&ID |
| `/index.html` `/config.html` | the real pages | serve the Data page |

The spectator config includes the P&ID geometry, valve display metadata and
sensors so the drawing shows live valve positions, pressures, pipe flow and
tank levels. Valve wiring, bang-bang configuration, autosequences and safety
policy remain omitted. Navigation offers Data and P&ID. Spectators can pan
and zoom the drawing, but cannot actuate valves, adjust simulator controls,
tare readings or change the stand. The shared client removes those controls,
the operator sidebar and the Escape-to-abort hotkey; the server independently
rejects every mutating request.

Telemetry is the one thing shared verbatim: spectators join the same SSE
broadcast set as the operator, so the numbers on the two screens are the same
numbers at the same instant. A viewing screen that lags is worse than none —
the crowd calls out a value the operator stopped seeing seconds ago.

### Controlling it

```bash
node server/index.js --spectator-port=9090   # somewhere else
node server/index.js --no-spectator          # off entirely
```

`GC_SPECTATOR_PORT` does the same as the flag. The spectator listener is on the
network by default while the control listener stays on the host computer.
If the spectator port is
taken the server says so and carries on — a port collision costs the crowd
their screen, not the operator their stand.

> The spectator port is a **courtesy barrier, not a security boundary**. It
> stops the honest accident — a leaned-on trackpad, a curious click, a phone
> in someone's pocket — which is the failure that actually happens on a test
> day. When enabled with `--allow-remote-control`, network control is behind a [PIN](#control-pin),
> which is a stronger courtesy and still not a security boundary. Put the
> stand on a network you trust.

---

## Control PIN

The control address is printed in the banner, and banners get read over
shoulders. Before anyone can open the Control Grid, the P&ID, the Data page or
the Config editor on the **control port**, the browser has to give the PIN in
`safety.controlPin`:

```json
"safety": { "controlPin": "1234" }
```

Four to twelve digits. The shipped file uses `1234` — change it on the Config
page (General tab, *Control PIN*) before a test; the change takes effect at the
next login without a restart. An empty string runs the port open, and the
banner says so in capitals:

```
  Access     control port asks for a PIN (safety.controlPin)
```
```
  Access     NO PIN — anyone who can reach the control port can command the stand
```

A team that would rather not keep the PIN in a tracked file can pass it on the
command line or in the environment instead, which overrides the config for as
long as the process runs:

```bash
node server/index.js --pin=2468
GC_PIN=2468 node server/index.js
```

### How it behaves

- **Every page and every API route on the control port waits for a session.**
  A browser without one is sent to `/login.html` and comes back to the page it
  asked for afterwards; an API call without one gets a `401`, which the client
  turns into the same trip. The only things served without a session are the
  login page, the css/js/img it draws with, `GET /api/auth` (branding, and
  whether a PIN is needed) and `POST /api/login`.
- **A session is a cookie**, `HttpOnly`, held in server memory, good for 24
  hours or until the server restarts. Each browser has its own; a second
  operator station enters the PIN once too.
- **The lock button** in the header (padlock, beside the theme toggle) ends this
  browser's session and shows the prompt again — "I am stepping away from this
  laptop". Other stations stay unlocked.
- **Guessing is throttled per address.** Five misses lock that address out for
  30 s, and every miss after that doubles the wait, up to 15 minutes. The prompt
  counts it down rather than going dead. Every miss is in the event log with
  the address it came from, so a run of them during a test is something the
  operator sees happen:

  ```
  [warn] Wrong control PIN from 10.33.186.72 — locked out for 30 s  (access)
  [info] Control console unlocked from 10.33.186.144  (access)
  ```

- **The spectator port never asks.** It cannot command the stand, so there is
  nothing for a PIN to protect, and a viewing address that needs a code does
  not get shared. Its trimmed config carries no `safety` section, so the PIN
  never leaves the control port.

### What it is not

The PIN travels in plain HTTP on the stand's own network and lives in a JSON
file the Config page edits. It stops the idle hand on a shared network and
says who is expected at the console; it does not make GC4 safe to expose
beyond the test site. Put the stand on a network you trust.

---

## Safety model

Every interlock lives on the server. The browser is a view, never the authority —
a stale tab, a dropped network link, or a second operator on another laptop
cannot bypass a rule.

| State | Behaviour |
|---|---|
| **DISARMED** | Valves marked `requiresArm` cannot be opened. Bang-bang sides marked `requiresArm` are told to stop (`b<side>0`). |
| **ARMED** | Full manual and sequence control. |
| **ABORT** | Latched. Every actuator is driven to its `abortState`. Only safe-direction commands are accepted until cleared; clearing leaves the stand DISARMED. |

The rule that makes this workable in practice:

> **A command toward a valve's configured `safeState` is always permitted** —
> disarmed, mid-abort, whenever. You can always make the stand safer, never less
> safe.

So a normally-open vent (`safeState: "open"`) can always be opened, even during
an abort, while a drain valve (`safeState: "closed"`) cannot be opened until the
abort is cleared.

### Shift to actuate

The same asymmetry, one layer up, in the browser:

> **Every command that moves the stand away from safe takes a held SHIFT.**
> Every command toward safe takes a bare click.

That covers opening a valve (on the Control Grid *and* the P&ID), starting an
autosequence, answering a script's hold point with PROCEED, and enabling a
bang-bang controller. Closing a valve, stopping a
sequence, disabling a controller, SAFE ALL, DISARM and ABORT all take one click,
with nothing held.

Hold SHIFT and every control that needs it outlines itself in amber, so which
buttons just went live is visible before anything is clicked rather than
discovered from a toast afterwards. The outline follows the valve, not the
button: a vent shows it when the next click would open it, and drops it once
open.

This is a **slip guard, not an interlock**. It is not a confirmation either —
there is nothing to read and nothing to dismiss, and the click still lands in a
single motion. It exists because on a wall of eleven near-identical buttons the
failure that actually happens is the mis-click. The rules that matter still live
on the server, which cannot see a keyboard.

Other protections, all per-item configurable:

- **Momentary actuators** — igniters auto-revert after `momentaryMs` even if the
  operator walks away or the browser closes.
- **Controller watchdog** — `maxOpenSeconds` tells the board to stop if it
  reports its press valve open that long without reaching setpoint. That is a
  leak or a dead transducer, and it stops the board from dumping the whole
  pressurant bottle into the atmosphere. Supervisory: it needs the heartbeat,
  so a dead link disables it while the board carries on regulating.
- **Abort thresholds** — `abortAbove` on a controller and `abortConditions` on a
  sequence are evaluated every control tick. A controller's threshold watches
  *both* the board's transducer and the DAQ's, because they are two different
  sensors on the same tank. `abortAbove` is **set in `stand.json` and nowhere
  else** — see [the panel](#the-panel).
- **One controller per valve** — while a board bang-bang side is live, manual
  and sequence commands to its valves are refused. Two command sources on one
  solenoid with no arbitration is the failure mode this replaced.
- **Taring is interlocked against closed-loop control** — a tare changes what
  every subsequent reading *means*. Zeroing a tank transducer sitting at 450 psi
  tells the stand it is at ambient, and anything acting on that number will then
  try to put 450 psi on top of the pressure already there. So a tare is refused
  while a sequence is running, and refused for any sensor an **enabled**
  bang-bang controller is steering on. ARM alone is not a reason to refuse:
  finding a drifted zero after arming is exactly when an operator needs this,
  and with no controller enabled and no sequence running, a tare moves a number
  on a screen and in the CSV, not a valve.
- **A config save while armed reloads every station.** Any section can be saved
  with the stand armed, wiring included — but valves, sensors, calibrations and
  the P&ID change what every command already on screen means, and a page builds
  its DOM from config once. So a structural save rebuilds every browser rather
  than leaving labels that no longer match what they command, warns before it
  does, and writes `*** CONFIG CHANGED WHILE ARMED ***` to the log and the CSV.
  Autosequences are taken in place: retiming a countdown changes nothing on
  screen. `safety.requireDisarmToEditConfig` restores the old lock, under which
  only autosequences may move while armed. **Nothing at all can be saved while
  a sequence is running**, and that one is not configurable — see
  [Config](#config-confightml).

Two things are deliberately *not* protected by a dialog:

- **Valve commands are never confirmed.** ARM is the gate; see
  [Control Grid](#control-grid-).
- **`requiresArm` is not editable from the control screen.** It is a policy for
  the stand, not a knob for the test, and a policy an operator can switch off
  mid-test is not a policy. It lives in the config file, behind the disarm.
- **Safe on exit** — Ctrl+C, an uncaught exception, or a SIGTERM all drive every
  actuator to its safe state before the process dies.

> **Note on hardware watchdogs.** This software safes the stand when *it* fails.
> It cannot help if the laptop loses power or the link drops. Your stand
> controller must implement its own watchdog and drive outputs safe on loss of
> comms. The `udp`/`serial` drivers send a heartbeat to support this.

### Comms loss (PANDA)

The board only ever hears from GC when the operator acts, so silence is not
evidence of a dead link — during a hold it is the normal case. It therefore
watches for an `h` heartbeat, which this driver sends at 5 Hz:

| Silence at the board | What the board does on its own |
|---|---|
| 600 ms | Both bang-bang controllers forced safe — press *and* vent closed |
| 10 s | Full self-disarm: arm relay dropped, sequence cancelled, all channels off |

Two rules on the ground-station side make this work, and both are load-bearing:

1. **Beat unconditionally** — never gated on ARM state or operator activity.
2. **Stop beating the moment the driver stops *hearing* the board**, even though
   the serial port is still writable. A one-way failure (our RX dead, TX fine)
   would otherwise hold the watchdog open on a stand nobody can see. Going quiet
   hands the board back to its own watchdog — the only thing still in a position
   to make the stand safe.

The board's watchdog is heartbeat-**gated**: dormant until it sees its first
`h`, so firmware flashed ahead of a heartbeat-capable ground station cannot
nuisance-disarm. It reports its own state once a second as
`LINK:<armed>:<lost>:<silentMs>`, and the driver raises an **error** in two
cases that both mean *the stand is unprotected*:

- `armed: 0` — the board has a watchdog but has never seen a heartbeat.
- **no `LINK:` line at all** within 10 s of a board that is otherwise talking —
  it is running firmware from before the watchdog existed. The absence of a line
  cannot raise its own alarm, so it is checked for explicitly. Reflash the board.

Both show in the link detail as `WATCHDOG UNARMED` / `NO WATCHDOG IN FIRMWARE`.

---

## The simulator

`--driver=simulator` is the default, and it is a lumped-parameter model of the
Draco stand as drawn in `Draco V4.02.pdf`. Every transducer on the P&ID reads
something that depends on the valves around it:

- **GN2.** Two bottle banks, one per bus, on PT1 and PT11, drawn down as they
  deliver. S1 and S2 push gas into the tanks through C1 and C3. PT2 sits
  between S1 and C1, so it reads the bottle's push while S1 is open and settles
  to tank pressure through the check valve once it shuts. PT12 is below C3 and
  reads the fuel tank.
- **Tanks.** Ullage pressure, propellant mass, and the hydrostatic head that
  separates PT4 and PT14 at the bottom from the ullage — the same head the
  P&ID turns into a level. PB1 and PB3 vent. RV2 and RV3 relieve. A sealed LOX
  tank self-pressurizes from boil-off, and every tank leaks a little.
- **LOX fill.** From the dewar through PB5 and C5, and only while the tank is
  below the dewar's head pressure: vent the tank to fill it. The LOX tank
  starts **empty**; fuel is hand-loaded before a test and starts full.
- **Run lines.** Cavitating venturis: flow is set by inlet pressure, the throat
  (PT22, PT24) drops to vapour pressure under flow and reads line pressure at
  rest. C2 and C4 isolate the manifolds (PT5, PT15) from the run valves.
- **Purge.** R1 regulates purge gas off the **fuel leg**, so PT32 only holds
  pressure once the fuel side is pressurized. RV5 relieves, B6 vents, and S4
  and S5 push purge gas into the manifolds.
- **Muscle bus.** The compressor keeps the surge tank between cut-in and
  cut-out on PT31, every actuator stroke costs it a slug, and S3 vents it. The
  PB valves are spring-return pneumatic actuators: below 50 psi they sit in
  their spring position whatever the coil says — lose the bus and the mains
  shut while the vents fall open, as they would on the stand. The current
  sense keeps reporting the coil, because that is what it measures.
- **Engine.** Ignites on its own once both propellants have flowed for a
  moment (the igniter is assumed live), so a cold-flow sequence burns. Thrust
  lands on the three load cells; TC5 follows the chamber.

The transducers are deliberately quiet — a few tenths of a psi on a tank
channel, a couple of psi on a 6000 psi bottle — so a trace reads as signal.

**The bang-bang regulator does not run in the simulator.** It runs in
`bb-firmware.js`, an emulation of the PANDA board, and the simulator talks to
it over the same ASCII grammar the real board uses, so `npm run sim` exercises
the real protocol end to end. The emulated board reads its own transducer
(PT3, PT13) with its own bias and noise; the DAQ channel it disagrees with is
the real situation.

### Hand valves and regulators

The hand valves (B1–B6) and the two regulators — R1 for purge, the compressor
cut-out for the muscle bus — have no channel on the real stand; a person at
the pad turns them. **In the simulator they are yours.** On the P&ID they
take the pointer: click a hand valve to open or close it (it fills green like
an actuated valve), click a regulator to set its pressure. A note on the
legend says so, and none of it appears on hardware, where the snapshot
carries no `sim` block and the drawing offers nothing clickable. There is no
ARM interlock on these, since nothing they touch is an actuator the stand
controls; each change is logged as a `SIM` command.

| Control | What it does |
|---|---|
| B1 | LOX fill line vent — halves the fill rate while open |
| B2 | LOX tank drain |
| B3 | Fuel tank manual vent |
| B4 | Fuel tank drain |
| B6 | Purge bus vent |
| R1 | Purge regulator, 0–300 psi (default 200) |
| AC-1 | Compressor cut-out, 0–150 psi (default 120); 0 switches it off |

The model's roles and tuning constants are at the top of
`server/hal/simulator.js`. It is tuned for plausible traces, not prediction —
do not size hardware from it.

---

## The MOE stand

MOE is the LOX/IPA flight vehicle and the ground support equipment that fills
and pressurizes it, drawn from `MOE P&ID V2.0.pdf`. Its config is
[`config/moe.json`](config/moe.json) and its wiring
[`config/hardware-moe.json`](config/hardware-moe.json).

```bash
node server/index.js --config=config/moe.json            # simulator
```

**Names are functions, not numbers.** The drawing calls a valve `LOX PRESS` or
`GROUND GN2 VENT` rather than `S1` or `PB3`, so the config does too: valve ids
like `LOX-PRESS`, `MOV`, `GND-LOX-FILL`, transducer ids like `GN2-BUS-PT`, and
P&ID tags that read the way the drawing does.

| On the vehicle | In the GSE |
|---|---|
| LOX PRESS, FUEL PRESS | GROUND LOX FILL, GROUND LOX VENT |
| LOX VENT, FUEL VENT, GN2 VENT (normally open) | GN2 BANG-BANG PRESS, GROUND GN2 PRESS, GROUND GN2 VENT |
| MAIN OXYGEN VALVE (MOV), MAIN FUEL VALVE (MFV) | GN2 QD CONTROL, LOX QD CONTROL |
| FUEL FILL SOLENOID | GROUND PNEUMATICS VENT |
| PTs: GN2 BUS, FUEL TANK, LOX TANK, ACTUATOR, LOX ENGINE, FUEL ENGINE | PTs: GSE MUSCLE, LOX FILL, GN2 FILL, GN2 REG, GN2 BOTTLE, FUEL FILL |

**The P&ID page** follows the rocket's own layout. The vehicle is the shaded
outline in the middle, top to bottom as it stands: GN2 tanks, the press
valves, the fuel tank, the LOX tank below it, the main valves, the engine. The
dashed boxes are the GSE, as on the drawing — GN2 supply and GN2 GSE on the
left, LOX GSE beneath them, GSE muscle and the fuel cart on the right — and
each crosses into the vehicle at its QD. The muscle manifold's outputs to the
ground valves end in flags rather than lines drawn across the whole sheet.

**Valve channels are placeholders.** The DC channel order is not decided, so
channels 1–15 run in P&ID order: 1–8 the vehicle, 9–15 the GSE. Change a
valve's `channel` in `moe.json` and its `dcChannels` entry in
`hardware-moe.json` together once the harness exists. Note the PANDA addresses
channels 1–12 and Draco's board senses DC1–DC11, so as numbered the last four
GSE valves need a second output board or a larger PANDA. The wiring file's
comment block says which.

### The MOE simulator

`meta.simModel: "moe"` in `moe.json` swaps in the MOE model
([`server/hal/sim-moe.js`](server/hal/sim-moe.js)); the emulated PANDA board,
current sense, tares and hand controls are Draco's, unchanged. The vehicle
starts **empty and vented**, so a full run is the real procedure:

1. **GN2.** Seal GN2 VENT and GROUND GN2 VENT, then use the COPV Press Tool
   (C): each Proceed raises the setpoint of the GN2 bang-bang loop, which runs
   in the ground station ([`server/gn2-press.js`](server/gn2-press.js)), not on
   the PANDA, and pulses GN2 BANG-BANG PRESS (DC15) against the PT picked on
   the GN2 card or in the tool (GN2 BUS PT by default; switchable while
   ARMED). The card's **overpressure close** is a second layer under the
   setpoint: the selected PT reaching it closes GN2 BANG-BANG PRESS and GROUND
   GN2 PRESS and turns the loop off, loop on or not. There is no ground
   regulator any more — GN2 BANG-BANG PRESS replaced it — so opening that
   solenoid by hand with GROUND GN2 PRESS open charges the bus toward full
   bottle pressure.
2. **LOX.** With LOX VENT open (it is normally open), close GROUND LOX VENT and
   open GROUND LOX FILL. A sealed tank stalls at dewar head.
3. **Fuel.** On the P&ID, open GROUND FUEL PRESS (shop air on the storage
   tank) and GROUND FUEL QD FILL, then open FUEL FILL.
4. **Press** with the bang-bang controllers, or by hand, then **HOT FIRE**.

One behaviour comes straight from the drawing and is worth knowing: the
**ACTUATOR REG is fed from the LOX press line**, downstream of its orifice. So
MOV and MFV — spring-return pneumatic valves on that regulator's bus — cannot
open until the LOX tank is pressurized. Command one early and it stays shut,
and the log says the actuator bus is why. The GROUND valves stroke on the GSE
muscle instead; vent it and they fall to their springs. A QD CONTROL valve
held open releases its QD, and nothing crosses it.

| Control | What it does |
|---|---|
| BOTTLE VALVES | GN2 supply bottles — start open |
| DEWAR VALVE | LOX dewar liquid valve — starts open |
| GROUND FUEL PRESS / VENT | Shop air onto the fuel storage tank / vent it |
| GROUND FUEL FILL, GROUND WATER FILL | Refill the storage tank |
| GROUND FUEL QD FILL | Storage outlet to the fuel QD |
| GROUND GN2 REG | Fill pressure, 0–4500 psi (default 4000) |
| ACTUATOR REG | Actuator bus, 0–300 psi (default 150) |
| AIR COMP | GSE compressor cut-out, 0–200 psi (default 150) |

---

## Customizing for your stand

Everything lives in [`config/stand.json`](config/stand.json). Nothing about a
particular stand is hard-coded anywhere in the UI. `config/stand.schema.json`
gives you autocomplete and inline validation in VS Code and most editors.

### Adding a valve

```json
{
  "id": "SV-HE-ISO",
  "name": "Helium Isolation",
  "group": "press",
  "type": "solenoid",
  "channel": 13,
  "normallyOpen": false,
  "requiresArm": true,
  "safeState": "closed",
  "abortState": "closed",
  "pid": { "x": 340, "y": 260, "rot": 90 }
}
```

It appears on the Control Grid, on the P&ID, in the CSV columns, and as a valid
target for autosequences immediately. `rot` is `0` for a horizontal pipe run and
`90` for a vertical one.

### Adding a sensor

```json
{
  "id": "PT-701", "name": "Regen Jacket Inlet",
  "kind": "pressure", "units": "psi", "channel": 16, "decimals": 1,
  "min": 0, "max": 1000,
  "warnHigh": 600, "dangerHigh": 750,
  "calibration": { "slope": 0.2442, "offset": -122.1 },
  "pid": { "x": 900, "y": 420, "lead": [960, 420] }
}
```

`calibration` converts raw ADC counts to engineering units:
`value = raw * slope + offset`. The `lead` is the point on the drawing the
instrument taps; a dashed line is drawn from the bubble to it.

**`pid` is optional, and omitting it is the right answer for a spare.** A
channel that is wired to the DAQ but not yet connected to anything has no tap
point, and inventing one puts a bubble on the drawing pointing at nothing. Such
a sensor still reads, still records, and still appears on the Data page and the
Control Grid strip — it is simply absent from the schematic until it has a
physical home. Draco's `TC5`–`TC8` are exactly this.

**Array order is display order** — within its group, a sensor appears on the Data
page, the Control Grid's readout strip and in the CSV in the order it sits in
`sensors`. On Draco that means each propellant leg reads in flow order: GN2,
tank upstream, tank downstream, venturi inlet, venturi throat, manifold. `kind`
also decides how the rate of change is quoted: `pressure` is per minute,
everything else per second.

### Showing a bang-bang board's own transducer

The PT a bang-bang loop regulates against is not a DAQ channel and cannot be a
`sensors` entry — it has no channel number, its readings arrive on the board
heartbeat, and its zero lives in the board's EEPROM. Declare it on the
controller that owns it instead:

```json
{
  "id": "bb-ox", "side": "L", "sensor": "PT4", "valve": "SV-LOXBB",
  "boardSensor": { "id": "PT3", "name": "LOX Tank Upstream" }
}
```

Everything else defaults from `sensor` — the DAQ channel this controller is
compared against, which is on the same tank with the same span — so `group`,
`units`, `min`/`max` and the warn/danger limits are inherited unless you give
them. The tag must not already belong to a `sensors` entry; the server refuses
the config if it does, because two different instruments behind one label on
the [Data page](#data-datahtml) is the failure that page exists to prevent.

It then appears in its group's column at the position its number earns it, with
no TARE button and marked as coming from the board. Omit `boardSensor` and
nothing changes anywhere.

### Grouping sensors

`group` names an entry in `sensorGroups`, which decides the column a sensor
lands in on the Data page, the outline colour of its card, and the colour of
its bubble on the P&ID:

```json
"sensorGroups": [
  { "id": "lox",  "label": "LOX",           "color": "#3b82f6" },
  { "id": "fuel", "label": "Fuel",          "color": "#ef4444" },
  { "id": "temp", "label": "Thermocouples", "color": "#eab308" }
]
```

Group by the **system**, not by the instrument type: a venturi belongs with the
propellant run it measures. Where the type *is* the useful grouping — the
thermocouples, the load cells — a group per type says exactly that.

`group` defaults to `kind`, so a config that predates `sensorGroups` still
groups by type the way it always did. A group a sensor names but the file never
defines is synthesized with a neutral colour rather than dropped: losing a
channel to a typo is the one outcome not worth risking.

### Writing an autosequence

In the Autosequences editor, **Use Panda Autosequencer** selects board execution
for that sequence and reveals **Send autosequence config to Panda**. Save & Apply
first, then send; GC waits for the firmware's `SEQ_ACK` and verifies the complete
echo before allowing Run (`f`). Panda stores one sequence in RAM, so send again
after selecting another sequence, changing its valve steps, or losing the link.

This uses `panda-firmware-main`'s `s<channel><coil-state>.<delay-ms>` CSV protocol:
delays follow each action, with a channel-zero wait for an initial delay. Normally
open valves use inverted coil states. The packet must fit 255 bytes and each gap
must fit 99,999 ms. Only valve steps are supported; momentary actuators and other
step actions require the GC sequencer. Abort conditions remain GC checks.
Panda execution requires ARM; **Stop disarms and safes the stand**, because the
firmware's cancellation command is `r`. Completion and step progress come from
Panda's reports. This option requires a connected Panda driver (`panda` or `stand`).

Use the **Autosequences** tab on the Config page — no JSON required. The format
below is what it produces, for reference or for editing by hand.

Steps fire when elapsed time reaches `t`, in order. If a tick runs late, any
steps it skipped over still fire, in order — the sequence keeps real time rather
than silently dropping commands.

```json
{
  "id": "seq-chill", "name": "LOX Chill-In", "style": "caution",
  "requiresArm": true, "confirm": true,
  "abortConditions": [
    { "sensor": "PT-301", "op": ">", "value": 250, "message": "Ox tank overpressure during chill" }
  ],
  "steps": [
    { "t": 0,  "action": "log",   "message": "Chill-in start" },
    { "t": 0,  "action": "valve", "target": "SV-OV", "state": "open" },
    { "t": 1,  "action": "valve", "target": "SV-LOX-FILL", "state": "open" },
    { "t": 45, "action": "valve", "target": "SV-LOX-FILL", "state": "closed" },
    { "t": 46, "action": "bangbang", "target": "bb-ox", "enabled": true, "setpoint": 120 }
  ]
}
```

Actions: `valve`, `bangbang` (`target: "*"` hits every controller), `log`,
`safeAll`, `abortStates`, `abort`, `end`, `gate`.

#### Gate checks

A `gate` step checks sensors at one point in the timeline and decides whether
the sequence may go on: after the LOX run valve opens, is the LOX manifold
pressure where it should be? Add one with **+ Step → Gate check**. The values
below are placeholders, not recommended limits.

```json
{ "t": 0.6, "action": "gate", "message": "LOX manifold up",
  "conditions": [{ "sensor": "PT-LOX-MAN", "op": "between", "min": 0, "max": 0 }],
  "match": "all", "timeout": 0.3, "hold": 0.1, "blocking": true,
  "onFail": "sequence", "failSequence": "seq-safe-shutdown" }
```

- `conditions` — one or more of `{sensor, op, value}` with `op` `>` `>=` `<`
  `<=`, or `{sensor, op, min, max}` with `between` / `outside` (inclusive). A
  sensor with no reading never satisfies a condition. `match`: `all` (default)
  or `any`.
- `timeout` — seconds after `t` the conditions have to come good. `0` (default)
  checks once, at `t`.
- `hold` — seconds they must then stay good, unbroken, to pass. Default `0`.
- `blocking` — `true` (default) holds the sequence clock while the gate waits,
  so no later step fires first; later steps slip by the wait, and the sidebar
  shows HOLD. `false` lets the timeline run on and checks alongside.
- `onFail` — `abort` (default: stand-wide ABORT, which runs the abort sequence),
  `sequence` (stop and run `failSequence` in this one's place — and ABORT if it
  cannot start), `safeAll`, `setValves`, `stop` (leave valves where they are)
  or `continue` (log it and carry on).
- `setValves` — drives each of `failValves` (`[{ "valve": "LOX-PRESS",
  "state": "closed" }, …]`) to its state from wherever it is. A bang-bang, GN2
  press or GOX purge loop holding one of them is turned off first. The valves
  are then commanded past ARM, ABORT and loop ownership; only a driver error or
  a hardware reconnect can stop one, and that is logged. Then the sequence
  stops, unless `failStop` is `false`, in which case it carries on. The list
  can also turn bang-bang loops on or off with `{ "bangbang": "bb-ox",
  "enabled": false }`. Use a controller id, or `"gn2Press"` for the GN2 loop.
  Loops are turned off before the valves are set and turned on after. Turning
  a loop off always goes through. Turning one on keeps that loop's own ARM,
  ABORT and reading checks, and a refusal is logged.

**Gated valve steps.** A valve step can carry the same gate as a `gate` field
(**Actuate → ONLY IF…** in the step inspector), so the valve is commanded only
once the conditions are met. If the gate fails, the valve is left as it is and
`onFail` runs. With `blocking: false` the rest of the timeline runs on, and the
valve actuates whenever its gate passes within `timeout`. A later step on the
same valve drops a gated command that is still waiting, so it can't fire late
and undo that step.

```json
{ "t": 0.8, "action": "valve", "target": "MFV", "state": "open",
  "gate": { "conditions": [{ "sensor": "PT-LOX-MAN", "op": ">", "value": 0 }],
            "timeout": 0.3, "onFail": "sequence", "failSequence": "seq-safe-shutdown" } }
```

Gates run on the GC sequencer only, not on Panda. Save refuses a gate whose
sensors are unknown, whose range is upside down, or whose fail sequences lead
back to the sequence it is in. Every open, pass and fail is written to the event
log with the readings that decided it.

### Redrawing the P&ID

`pid.components` are the static symbols, `pid.pipes` are polylines between
`[x, y]` points. A coordinate shared by two or more pipes is automatically dotted
as a tee — so a tee has to be a *vertex* of the header it sits on, not a point
somewhere along a segment. `flowWhen` lists the valves that must all be open
for a line to animate; `flowAny` lists valves of which at least one must be,
for a line fed from two places:

```json
{ "id": "p-fuel-run", "fluid": "fuel",
  "points": [[470,510],[470,790],[1150,790],[1150,620],[1240,620]],
  "flowWhen": ["MV-F"] }

{ "id": "p-fuel-inj", "fluid": "fuel",
  "points": [[730,700],[730,740]],
  "flowAny": ["MV-F", "SV-FPURGE"], "pressureSensor": "PT15" }
```

`pressureSensor` names the transducer that measures the section; the line
draws bold while it reads at or above `pressurizedAbove` on the pipe, else
`pid.pressurizedPsi`, else 50. A stale sensor bolds nothing. Split a line
wherever the two sides would actually hold different pressure: at a valve, the
way the run lines split at PB2 and PB4, and at a check valve that isolates one
side, the way the LOX fill line splits at C5 (dewar side flows on PB5, tank side
reads PT4) and the run lines stop reading PT5 and PT15 upstream of C2 and C4.
Two pieces meeting end to end draw no tee dot; only three line ends do.

Symbol types: `tank`, `bottle`, `engine`, `regulator`, `filter`, `venturi`,
`orifice`, `check-valve`, `relief-valve`, `burst-disk`, `vent-stack`, `drain`,
`qd`, `terminator`, `thrust-mount`, `valve-manual`, `text`, `logo`, `region`.
Every component takes `rot`, and:

- **`labelSide`** — `left`, `right` or `top` instead of the default below. Use
  it for anything on a vertical line, where "below" means "on the pipe".
  `labelOffset` overrides the distance. A valve's `pid` block takes `labelSide`
  too; a vertical valve (`rot: 90` / `-90`) defaults to the side away from its
  actuator.
- **`scale`** — draws the symbol smaller or larger without touching its label.
  The manual valves on the stand are `valve-manual` at `0.7`.
- **`count`** on a `bottle` — draws a bank of that many bottles inside `w`,
  sharing one manifold. The pipe starts at `(x, y - h/2 - 24)`.
- A **`terminator`** is a flag with its `label` drawn inside it; `rot: 180`
  points it left. Its width follows the caption.
- A **`region`** is a box around part of the system, drawn under the pipes
  with its `label` in its top-left corner. Unlike every other symbol, `x`/`y`
  is its **top-left corner** and `w`/`h` its size. The default is the dashed
  box a P&ID draws around ground support equipment; `"variant": "vehicle"` is
  a solid, lightly shaded outline, which MOE uses to set the rocket apart from
  everything on the ground.
- A valve's `pid.tag` may run to two lines with `\n` (`"GROUND\nLOX FILL"`),
  for a stand that names valves by function. A sensor's `pid.tag` replaces the
  sensor id inside its bubble, for ids too long to fit (`GN2-BUS-PT` draws as
  `GN2 BUS`); past eight characters it is set smaller rather than spilling out.

Add a service by adding a key to `pid.fluids` — it gets a colour, a line width,
and a legend entry automatically.

The **title block** in the top-left corner is three ordinary components: a
`logo` and two `text` lines. The page has no heading of its own, so this is
what names the drawing.

```json
{ "type": "logo", "id": "LOGO-1", "x": 24, "y": 40, "w": 31, "h": 41,
  "src": "/img/draco.png", "srcDark": "/img/draco-white.png" }
```

`x`/`y` are the CENTRE of the box, and `srcDark` is swapped in on the dark
theme so a black mark does not vanish. **`w`/`h` size the image's canvas, not
the mark**: the fit is `meet`, so any transparent margin in the artwork sits
inside the box and the visible mark comes out smaller than the numbers look.
Size it by eye against the title text rather than from the file's dimensions —
Draco's dragon is a 240x320 PNG whose ink only fills the middle 186 rows.

### Look and feel

`ui.accent` retints the whole interface (text colour on the accent is chosen
automatically for contrast). `ui.defaultTheme` sets light or dark for operators
who have not picked one on their machine. `ui.gridColumns` controls the valve
grid's density; the Data page takes its columns from `sensorGroups` instead.
Remove an entry from `ui.pages` to hide that page from the header.

### Branding

Two logo slots, each with a light and a dark variant:

```json
"ui":   { "logo":      { "light": "/img/erpl-black.png", "dark": "/img/erpl-white.png", "height": 19 } },
"meta": { "standLogo": { "light": "/img/draco.png",      "dark": "/img/draco-white.png", "height": 24 } }
```

`ui.logo` is the organization wordmark at the far left; `meta.standLogo` is the
stand badge beside its name. The P&ID title block takes its own mark from a
`logo` component in `pid.components` (`src` plus `srcDark`).

Supply **both** variants. These marks are silhouettes on transparency, so the
wrong one is invisible rather than merely off-colour. Full-resolution originals
live in [`assets/`](assets/); the web-sized copies actually served are in
`public/img/`.

---

## Connecting real hardware

Drivers live in [`server/hal/`](server/hal/). Pick one at startup:

```bash
node server/index.js --driver=simulator                              # default
node server/index.js --driver=stand                                  # the Draco stand
node server/index.js --driver=udp --host=192.168.1.50 --driver-port=5000
node server/index.js --driver=serial --port-name=COM4 --baud=921600
```

`udp` is dependency-free. `serial` and `stand` need `npm install serialport` —
the only package this project will ever ask you for, and only for those drivers.

### Watching the PANDA link

```bash
node server/index.js --driver=stand --panda-tap
```

Opens a second terminal printing every line the board sends and every command
sent to it, byte for byte:

```
14:22:07.184 <   16B  s0.00,0.00,0.38\r
14:22:07.190 >   20B  BF450.0,30.0,250,500
14:22:07.203 <   25B  EVT:184320:CFG_PUSH:f:sp=450.0
```

`<` is board→host, `>` is host→board. Control and high bytes are escaped, and
a line containing anything more surprising than CR or TAB also gets a hex dump
— a stray NUL or a set high bit is usually the answer when a line is being
parsed as something nobody expected.

A serial port has exactly one owner, so this cannot open the port itself: the
server relays. The window attaches over loopback (never the pad network — it
carries every command the board is given) and is **read-only**, deliberately.
A debug window that can actuate is one somebody actuates by accident.

If the terminal does not open — spawning one depends on the desktop, not just
the OS — the server prints the command to run in a window of your own. The
flag is refused outright on drivers with no serial link, rather than opening a
window that stays empty and reads as a silent board.

For the current-sense channels specifically, `GC_DEBUG_DC=1` is narrower and
usually more useful: it prints the `s` line broken out by wire position with
each position's running range, so actuating one valve shows which index moves.

### The Draco stand (`--driver=stand`)

The stand splits reading from actuating across two boxes, so this driver
composes two devices behind the single HAL interface:

| Device | Hardware | Role |
|---|---|---|
| `nidaq` | NI cDAQ-9189 — 9237 (load cells), 9208 (4–20 mA PTs), 9211 ×2 (thermocouples) | Instrumentation |
| `panda` | Custom Teensy board, USB serial 460800 8N1 | Valves, igniter, arm latch |

Wiring lives in [`config/hardware.json`](config/hardware.json) — chassis name,
card slots, serial port, and the channel maps that tie hardware channels to
sensor ids. **Draco's is tracked in this repo**, so a fresh clone runs against
the stand as wired:

```bash
npm run stand
```

That is a deliberate change from how this kind of file is usually handled. The
numbers in it — the DC channel order,
the load-cell slopes, the PT full scales — were measured, argued about, and
corrected against hardware. Keeping them out of version control meant every
correction lived on one laptop, and the calibration that matters most had no
history at all. MOE's wiring is its own file,
[`config/hardware-moe.json`](config/hardware-moe.json), and
[`config/hardware.example.json`](config/hardware.example.json) remains as the
template for a new stand; do not assume any two of them agree.

Each wiring file says which stand it belongs to (`"stand": "Draco"`), and the
server refuses to start when that disagrees with the config's
`meta.standName` — so MOE can never be driven on Draco's channel map, or the
reverse. Pass the right one with `--hardware-config`; the startup window does
it for you:

```bash
node server/index.js --driver=stand --config=config/moe.json --hardware-config=config/hardware-moe.json
```

It is still deliberately a **separate file from `stand.json`**, so wiring
does not churn when someone retimes a sequence. Edit it from **Config >
Channels**: drag sensors and valves into order and between groups, and pick
each one's name, range and hardware input (NI-DAQ card channel or PANDA input
for a sensor, PANDA DC1–16 for a valve). The PT range max is also written as
the NI channel's 4–20 mA span. A wiring change is refused while ARMED; saving
one backs the file up to `config/backups/`, restarts the NI-DAQ and PANDA
links on `--driver=stand`, and drives every actuator to its safe state.

**Channel maps are the thing to get right.** DAQ channel indices restart at 0
on every card, so a bare channel number is ambiguous. Keys carry the card:

```json
"channelMap": { "pt2": "PT1", "lc0": "LC1", "tc3": "TC4" }
```

`pt0` is NI-9208 `ai0`; `tc0`–`tc3` are the slot-3 9211 and `tc4`–`tc7` the
slot-4 one. A channel not in the map is still acquired and logged, but never
becomes a sensor reading.

### Where the names come from

`sensor_config.xlsx` at the repo root is the master naming source, and
`Draco V4.02.pdf` is the drawing those names appear on. Sensor ids in
`stand.json` are the **P&ID tag** (`PT4`, `TC1`, `LC4`), because that is what
the diagram labels and what an operator reads off the stand.

Two traps the workbook sets, both of which will silently mis-wire a channel:

- **The `id` column is not the P&ID tag.** `id` is the DAQ-side label
  (`PT5E`), while the tag the drawing shows is the leading token of the
  `name` column (`PT4 LOX Tank Downstream` → `PT4`). They are offset from
  each other by the wiring.
- **DC current is reported in channel order.** `hardware.json` keys
  `dcChannels` by position on the board's `s` line and carries the channel
  in `id`; position N is DC(N+1), so the first reading is DC1. Each entry's
  `valve` must be the valve whose `channel` in `stand.json` is that DC
  number — change both together.

  | `s` position | 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 |
  |---|---|---|---|---|---|---|---|---|---|---|---|---|
  | channel | DC1 | DC2 | DC3 | DC4 | DC5 | DC6 | DC7 | DC8 | DC9 | DC10 | DC11 | DC12 |
  | valve | S2 Fuel BB | S1 LOX BB | PB3 Fuel vent | PB1 LOX vent | PB4 Fuel run | PB2 LOX run | S4 LOX purge | S5 Fuel purge | S3 Muscle bus vent | PB5 LOX fill | spare | PB6 GOX purge |

  An earlier board revision reported two reversed banks (DC8…DC1, then
  DC12…DC9); that order no longer applies (2026-10-07). Verify by actuating
  each valve from GC and watching which channel draws current; do not read
  the order off the workbook.

Valve `abbrev`s are prefixed with the drawing tag (`PB2 OX RUN`) so a button
in the UI can be matched to a symbol on the P&ID without a lookup table.

The tank-upstream transducers are **PT2** (LOX) and **PT12** (fuel). They were
carried as PT3 and PT13 here for a while, which are the tags of the bang-bang
board's *own* transducers — a different pair of sensors on the same tanks, read
by the board rather than by the DAQ. The DAQ channel map still reads
`"pt3": "PT2"` and `"pt7": "PT12"`: the key is the NI-9208 channel index, the
value is the P&ID tag, and they were never meant to match.

NI-DAQmx binds only to Python, so acquisition runs in
[`server/hal/devices/daq_streamer.py`](server/hal/devices/daq_streamer.py),
spawned as a child process speaking newline-JSON over stdio. You need the
NI-DAQmx Runtime and `pip install nidaqmx`. Because stdin is a real
back-channel, tare and calibration commands are ordinary messages rather than
sentinel files dropped in a polled directory.

Taring lives there rather than in the Node server on purpose: the sidecar
zeroes against the last raw sample the card actually took, in the card's own
units, *before* conversion to psi. A zero applied further up would only correct
the display, leaving the raw trace and the conversion disagreeing with it. Each
channel carries its current offset in every telemetry frame, so the host
re-learns the truth after a sidecar restart instead of reporting a stale zero.

A channel with no valid reading — an open transducer — keeps whatever tare it
already had and is named in the reply, rather than being silently zeroed to
nothing.

Three hardware notes that cost real time to rediscover:

- **The 9237 (DSUB) does not expose `ai_adc_timing_mode`** and rejects it with
  `-200452`. Its rate then coerces to 12800/8 = 1612.9 Hz; the streamer sizes
  the buffer to match and drains it each pass, which sustains that rate with
  no overruns. Optional DAQmx properties are all set best-effort for this
  reason — an unsupported one degrades the stream instead of killing the task.
- **The 9211 has no sample clock.** It is read on demand (~350 ms per call)
  from its own thread, so the control loop never blocks on it.
- **PANDA `p` lines carry volts across the shunt, not milliamps,** on current
  firmware. Getting this wrong yields plausible-looking garbage rather than an
  obvious failure, so `ptInputMode` is explicit in the config.

If the PANDA is marked `"required": false`, GC-4 will still come up on DAQ
data alone and refuse valve commands — useful for instrumentation checkouts.

Both speak the same ASCII line protocol, small enough to implement on a Teensy
or ESP32 in an afternoon:

```
GC  -> controller     SET <channel> <0|1>      energize / de-energize an output
                      SAFE                      drive all outputs safe
                      PING <seq>

controller -> GC      T <millis> <ch>:<raw> <ch>:<raw> ...   telemetry frame
                      PONG <seq>
```

`raw` is whatever your ADC produces; per-sensor `calibration` converts it. The
driver handles normally-open valves for you — a NO valve is energized to *close*,
so `SET` always carries the correct coil state for the commanded flow state.

To support different hardware (LabJack, NI DAQ, Pi GPIO, Modbus PLC), implement
five methods and register the class in `server/hal/index.js`:

```js
async init(config)            // one-time setup
setValve(valveCfg, state)     // state is 'open' | 'closed'
read()                        // -> { sensorId: engineeringValue }
get status()                  // -> { name, connected, detail, lastRxAt }
async close()
```

`safeAll()` is optional but recommended. So is the zeroing pair, which is what
puts TARE buttons on the Data page:

```js
tareSensors(ids, { clear })   // -> { ok, tared: [], unsupported: [], error? }
tareStatus()                  // -> { sensorId: offsetInSensorUnits }
```

`tareStatus()` must return an entry for every sensor the device *can* zero,
`0` included — the presence of the key is what tells the UI to offer a button,
and its value is what the button displays. A driver that implements neither
simply shows no tare controls. `unsupported` is an ordinary answer, not a
failure: a composite stand offers the same list of ids to each of its devices
and lets them claim what they own.

`lastRxAt` is when the driver last received data (`Date.now()`, or `0` if it
never has). The header's link indicator turns it into **LIVE** or an age, so a
driver that omits it reads as "never came up" the moment it disconnects. A
driver that synthesizes its data — the simulator — reports the current clock.

A driver that fronts several boxes reports `devices: [{ key, connected,
required, lastRxAt, detail }, ...]` as well, and gets one indicator per entry;
see `composite.js`. Everything else gets a single indicator automatically.

---

## Data recording

**The log control lives in the header, on every page.** A button that reads
**Start New Log File**, a stop square that appears only while a file is open, and
an indicator: a green dot and the file name while logging, a grey dot and
*Not Currently Logging* when not. Clicking the indicator lists the recordings on
this machine with download links, newest first.

Starting asks for a test name, prefilled with the last one used and submitted on
Enter, then opens `data/{stand}_{date}_{time}_{name}.csv`. Pressing **Start New
Log File** while one is already open closes it and starts a fresh one, so a
second attempt lands in its own trace rather than at the end of the first.

It is in the header rather than the sidebar for two reasons: it is the same
decision from every screen — the Data page has no sidebar and previously had no
way to start a recording at all — and it belongs beside the ARMED and link chips,
because *are we getting this on tape* is a status question of exactly that kind.

> **Nothing but an operator starts or stops a file.** Not a sequence, not a
> countdown, not an abort. A sequence that opened its own file split one test
> across two traces; one that closed a file ended the recording seconds after
> cutoff, while the stand was still pressurized and still the interesting part.
> A sequence may write notes into whatever file is open — they land in the
> `event` column — and that is the whole of its authority over recording.

One row per sample at `recording.rateHz` (default 50 Hz):

| Column | Notes |
|---|---|
| `timestamp`, `elapsed_s` | ISO wall clock, and seconds since the file opened |
| `PT21 LOX Venturi Inlet (psi)`, … | One per sensor: tag, name and units |
| `Thrust Combined (lbf)` | One per `recording.derived` entry — see below |
| `DC1 LOx Tank BB (state)`, … | One per valve, `1` open / `0` closed |
| `bb-fuel setpoint`, `bb-fuel enabled`, `bb-fuel board psi`, … | What we asked the board for, and what it reported back |
| `armed`, `sequence` | Stand state and the running sequence id |
| `event` | Log lines emitted since the previous row |

**Headers carry the name, not just the tag** — `PT21 LOX Venturi Inlet (psi)`,
not `PT21 (psi)`. Analysis scripts select columns by that string, and a bare tag
makes every plot script a lookup table against a config file it does not have.
This is the format the team's combined traces already use, so a GC-4 recording
drops straight into the same notebooks. `°F` is written `degF`: the degree sign
is correct on screen and a liability in a file opened by Excel on one laptop and
pandas on another.

Valve columns lead with the **board's own channel name** (`DC1`, `DC2`, …) where
the hardware config declares one, because that is what the wiring diagram, the
firmware log and every previous trace call that actuator. Where it does not, the
valve's `stand.json` tag is used instead.

`recording.derived` adds columns computed from other channels:

```json
"derived": [
  { "header": "Thrust Combined", "units": "lbf", "sum": ["LC1", "LC2", "LC3"], "decimals": 3 }
]
```

Declared rather than inferred — which load cells add up is a property of the
stand, and guessing it wrong corrupts a thrust curve silently. A row where any
input is missing is left blank rather than partially summed.

Because commands, arm state, and sequence progress are all *in the same file* as
the data, a single CSV tells the whole story of a test — you can see exactly what
the chamber pressure was doing the instant the main valve was commanded.

A `.meta.json` sidecar next to each CSV stores the complete config used for that
run — calibrations, setpoints, sequences — so a trace can still be interpreted
correctly months later, after the stand has been rebuilt twice.

---

## Keyboard shortcuts

| Key | Action |
|---|---|
| **`Esc`** | **ABORT, immediately** |
| `Shift` (held) | Arms every control that moves the stand away from safe |
| `T` | New timer / stopwatch (optionally a PT leak check) |
| `\` | Show / hide the control sidebar |
| `0` | Reset P&ID zoom and pan |
| `+` / `-` | Zoom the P&ID |
| `L` | Lock / unlock the P&ID view |
| `Ctrl+S` | Save the configuration (Config page) |
| `Ctrl+S` | Save the script file (Scripts page) |
| `Ctrl+Space` | Open completion (Scripts page editor) |
| `Ctrl+Shift+Enter` | New `# %%` cell (Scripts page editor) |
| `Tab` / `Shift+Tab` | Indent / dedent the line or every selected line (Scripts page editor) |
| `Ctrl+Z` / `Ctrl+Y` | Undo / redo (Scripts page editor) |
| `Shift` + a sequence's key | Run that autosequence (see below) |

**Escape aborts, from any page and from inside any text field.** A panic key that
only works when focus happens to be in the right place is not a panic key. It
fires without a confirmation, because that is the point.

The Scripts page editor keeps this rule: it handles Tab, Enter, Backspace, Ctrl+S, Ctrl+Z / Ctrl+Y,
Ctrl+Space and Ctrl+Shift+Enter, and **nothing else, Escape above all**. Its completion list is
dismissed by clicking elsewhere or typing on, never by Escape, so Escape aborts with the list open too.

The single exception is an **open dialog**, which keeps Escape as its own cancel.
Otherwise dismissing the ARM confirmation would trip the stand — the one moment
Escape unambiguously means "not that".

**Autosequence keybinds.** A sequence can be given a key in the Config page
(Autosequences → Sequence tab → Keybind: click *Set key* and press it; stored
as `keybind`, e.g. `"KeyP"`). Hold `Shift` and press it to run the sequence
exactly as if its sidebar button were clicked with Shift held: the same
ARM and abort interlocks, the same confirmation dialog. `Shift` is required
even if `ui.requireShiftToActuate` is off, and a bare press only reminds you
of that. Letters, digits and numpad digits only, minus the keys above
(`T`, `C`, `G`, `L`, `K`, `0`); hidden sequences ignore theirs; spectator
windows and the Config page do not respond.

Beyond that there is still **no keyboard shortcut for valve actuation**. Abort drives
everything to a known safe state; a mis-keyed valve command does the opposite.

---

## Architecture

```
Start GC-4.bat     double-click entry point — opens the startup window
tools/
  gc-launcher.ps1  the startup window; builds a server/index.js command line
server/
  index.js         HTTP, REST API, SSE telemetry stream, static files
  auth.js          the control-port PIN gate: sessions, lockouts, the public routes
  spectator.js     the read-only viewing port — no mutating routes exist on it
  state.js         StandController — authoritative state, interlocks, tick loop
  config-store.js  load / validate / hot-reload, timestamped backups
  bangbang.js      pushes config to the board's regulator; supervisory trips
  sequencer.js     time-based autosequence engine + abort condition monitor
  recorder.js      CSV writer and metadata sidecars
  hal/
    index.js       driver registry + the composed `stand` driver
    simulator.js   lumped-parameter model of the Draco stand, tag for tag
    udp.js         Ethernet controller (dependency-free)
    serial.js      USB serial controller (needs `serialport`)
    nidaq.js       NI cDAQ instrumentation, via the Python sidecar
    panda.js       PANDA board actuation over USB serial
    bb-protocol.js the board's bang-bang wire format, both directions
    bb-firmware.js an emulation of the board's regulator, for the simulator
    composite.js   several devices behind one driver interface
    devices/
      daq_streamer.py   NI-DAQmx acquisition, newline-JSON over stdio
config/
  stand.json       THE config — everything is generated from this
  stand.schema.json  JSON Schema for editor autocomplete
  hardware.json    Draco's wiring for --driver=stand — tracked
  hardware.example.json  the same, as a template for another stand
public/
  *.html           one page per window; login.html is the PIN prompt
  js/bus.js        the only module that talks to the network
  js/chrome.js     shared header and control sidebar
  js/pid-symbols.js  ISA symbol library
  js/page-*.js     per-page logic
```

The control loop runs at `telemetry.sampleRateHz` (50 Hz default). Each tick
reads sensors, runs controllers, advances the sequencer, and feeds the recorder.
Snapshots are pushed to browsers at `telemetry.streamRateHz` (20 Hz) over
Server-Sent Events; commands go back over plain `POST`. SSE was chosen over
WebSockets because it needs no dependency, reconnects on its own, and telemetry
is inherently one-way — command latency over local HTTP is a few milliseconds.

Every command response carries a fresh state snapshot, so the UI reflects the
true post-command state immediately rather than optimistically predicting it. A
rejected command can never leave a valve looking open when it is closed.

### API

| Method | Route | Purpose |
|---|---|---|
| `GET` | `/api/stream` | SSE: `state`, `log`, `config` events |
| `GET` | `/api/state` `/api/config` `/api/history` `/api/events` | Snapshots |
| `POST` | `/api/arm` `/api/abort` `/api/abort/clear` | Stand state |
| `POST` | `/api/alerts/mute` | `{muted}` — mute or unmute the PT alert tray on every station |
| `POST` | `/api/valve` `/api/safe-all` | Actuation |
| `POST` | `/api/tare` | Zero instrumentation: `{sensors:[…]}` or `{kind:"pressure"}`, plus `clear` to undo |
| `POST` | `/api/controller` | Bang-bang: `enabled`, `setpoint`, `deadband`, `maxOpenMs`, `minIntervalMs`, `ventTrigger`, `ventAuto`, `maxOpenSeconds`, plus the overrides `vent` and `abort`. **Not** `abortAbove` — that is a `stand.json` setting and is refused here |
| `POST` | `/api/sequence/start` `/api/sequence/stop` | Autosequences |
| `GET` | `/api/auth` | Whether the control port wants a PIN, whether this browser has a session, and the branding for the login page. Served without a session |
| `POST` | `/api/login` `/api/logout` | `{pin}` sets the session cookie; 401 with `retryAfterMs` on a miss. Logout ends this browser's session |
| `POST` | `/api/sim/valve` `/api/sim/regulator` | Simulator only: `{id, state}` or `{id, toggle:true}` for a hand valve, `{id, psi}` for a regulator. 409 on any other driver |
| `POST` | `/api/record/start` `/api/record/stop` | Recording |
| `GET` | `/api/record/list` `/api/record/download/:name` | Recorded files |
| `PUT` | `/api/config` | Validate, back up, save, hot-reload. With `safety.requireDisarmToEditConfig`, an armed stand accepts only autosequence and alert-bound changes |

The [spectator port](#spectator-view) serves only the `GET` rows of that table,
minus the recordings, and refuses every other method before it looks at the
path. Every other row on the control port needs the [PIN](#control-pin)
session cookie.

---

## Testing

```bash
npm test
```

Unit tests cover the logic whose mistakes are silent on real hardware:

- **PANDA line parser** — volts→mA→psi, normally-open coil polarity, the
  `1`–`9`,`A`–`C` solenoid tokens, partial-chunk reassembly.
- **The simulator** (`server/hal/simulator.test.js`) — against the real
  `stand.json`: that every tag reads, which valve moves which pressure, what
  the check valves stop, that the purge bus follows the fuel leg, that a lost
  muscle bus drops the pneumatic valves to their springs, and that the
  transducers stay quiet.
- **Composite driver** — routing, degraded-mode behaviour, the per-device link
  state the header indicators read, and which device a tare is routed to.
- **NI-DAQ addressing** — sensor id to card and channel. A tare that lands on
  the wrong channel zeroes a transducer nobody was looking at and leaves the
  intended one reading as before, with nothing on screen to say so.
- **The PIN gate** (`server/auth.test.js`) — that a wrong PIN never yields a
  session, that the right one is refused during a lockout, that the lockout
  grows and is per address, that sessions expire and a logout ends one, and
  that the list of routes reachable without a session is exactly the login
  page and what it needs.
- **The spectator port** (`server/spectator.test.js`) — that every mutating
  method is refused, that the trimmed config carries no valve, controller,
  sequence or interlock, that the recordings and the control pages are not
  reachable, and that a path traversal does not escape `public/`. The reason
  this is tested at the HTTP layer rather than through the UI is that the UI is
  not what enforces it.
- **Client lookups** (`public/js/bus.test.js`) — the rate-of-change fit and
  sensor grouping. "The tank is filling at 50 psi/s" is a number an operator
  acts on, and a sign error or a botched window reads as a plausible number
  rather than as a fault.
- **The bang-bang wire format** (`server/hal/bb-protocol.test.js`) — encoding
  byte for byte against `HANDOVER_COMMS.md` §5, and two decode properties that
  fail silently when they are wrong: prefix checks must precede the comma test
  (or every `CFG_PUSH` confirmation is filed as telemetry and never reaches the
  operator), and the heartbeat's pressure field must stay optional (or a legal
  5-field heartbeat reads a pressurised tank as 0 psi).
- **The ground station's half of the loop** (`server/bangbang.test.js`) — that
  the host never commands the valve, in a full run; that the deadband is
  doubled on the wire; that nothing is enabled before the board's echo confirms
  the config; and that nothing ever gates a *stop*. The fake board in these
  tests is the real emulated firmware driven over the real wire format, so they
  are end to end through the protocol rather than against a mock that agrees by
  construction.
- **The emulated board** (`server/hal/bb-firmware.test.js`) — the hysteresis
  band, the pulse and dwell timers, auto-vent, and the latched abort. These
  assert what the board is *believed* to do. A failure means the emulation
  drifted from the spec; a disagreement with real hardware means the spec was
  wrong.

They need no hardware attached.

The simulator exists so the software can be exercised end to end without
hardware. It models pressurant blowdown, tank pressurization and venting, injector
flow against chamber pressure, combustion, thrust, and thermal response. A hot
fire produces a sustained ~400 psi chamber pressure at ~630 lbf on the shipped
config.

It is tuned for *plausible traces to shake out the UI and sequences*, not for
engineering-grade prediction. **Do not size hardware from these numbers.**

Two things worth knowing if you modify it:

- Physics is integrated in fixed 5 ms sub-steps regardless of how long the host
  actually took between ticks. These are explicit-Euler relaxations, so a
  stretched tick (timer jitter, GC pause, a busy laptop) would otherwise let
  chamber pressure leap past tank pressure, zero the injector Δp, and "flame out"
  an engine that is physically running fine.
- `pressGain` is deliberately modest. Set it high enough that a tank fills faster
  than one control tick can react and bang-bang will overshoot its whole
  deadband — a simulator artefact, not something a real solenoid does.

Role-to-tag mapping lives at the top of `simulator.js`; edit it if your stand
uses different tags, or just run against `--driver=udp`.
