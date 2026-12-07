# ERPL Ground Control — Style Guide

The look of every GC4 page. It replaces the visual rules in `MODERN_GUI.md` §1–8
(that file's §9–12 engineering lessons still hold). Reference point: SpaceX's ground
software — near-black, thin lines, one technical typeface, colour only where it means
something — but with ERPL's own palette, its gold, and its angled-cut motif.

## 1. Principles

1. **The data is the brightest thing on screen.** Chrome (borders, labels, nav) sits two
   steps darker than values. If a reader's eye lands on a border first, the border is wrong.
2. **Colour is meaning.** State colours mean state. ERPL gold means "this is where you are"
   (active page, selected item, focus). Neither is ever used as decoration.
3. **One typeface.** Every glyph on every page is Bahnschrift. Hierarchy comes from size,
   weight, width and case, not from a second family.
4. **Hierarchy before boxes.** Group with space and a section label first; a border only
   where two regions really are different things.
5. **Nothing moves unless the stand is moving.** No pulsing dots, no glowing "live" lights,
   no animated borders. A value changing is the animation.

## 2. Typeface

```css
--font: "Bahnschrift", "D-DIN", "DIN Alternate", "Barlow", "Segoe UI", system-ui, sans-serif;
```

Bahnschrift ships with Windows 10+ (every stand machine), is a DIN — the same industrial
lineage as SpaceX's displays — and is variable in weight (300–700) and width (75–100%).
No web font is fetched; a stand has no internet.

| Role | Size | Weight | Width | Case / tracking |
|---|---|---|---|---|
| Live value (cards, tiles) | 18–28px | 600 | 100% | tabular-nums |
| Page title | `--fs-xl` 20px | 600 | 100% | — |
| Section title | `--fs-lg` 15px | 600 | 100% | — |
| UI text, names | `--fs-base` 13px | 400 | 100% | — |
| Secondary text | `--fs-md` 12px | 400 | 100% | — |
| Eyebrow / column head / chip | `--fs-xs` 10px | 600 | 75% (condensed) | UPPER, +.08em |
| Units, tags, timestamps | `--fs-sm` 11px | 400 | 87.5% | tabular-nums |

- `--mono` remains as an alias of `--font` so existing rules keep working; code editors
  (script editor, JSON) are the one place a monospaced face is allowed, via `--code`.
- Every number: `font-variant-numeric: tabular-nums`.
- Weight 700 only where weight is the message: ABORT, ARMED.

## 3. Colour

### Dark (primary — the stand runs at night)

| Token | Value | Use |
|---|---|---|
| `--bg` | `#06080b` | Page, P&ID canvas |
| `--surface` | `#0b0e12` | Header, sidebar, panels |
| `--surface-2` | `#10151b` | Cards, tiles, inputs |
| `--surface-3` | `#171e26` | Hover, pressed, selected row |
| `--border` | `#1b232c` | Hairlines between regions |
| `--border-strong` | `#2a3542` | Input borders, card edges on hover |
| `--text` | `#d7dee5` | Values, names |
| `--text-muted` | `#8a96a3` | Secondary text |
| `--text-faint` | `#55616d` | Eyebrows, units, axis ticks |

| Token | Value | Meaning |
|---|---|---|
| `--gold` | `#f0b323` | ERPL identity; active nav, selection, focus ring. **Never a state.** |
| `--ok` | `#34d17a` | Open, flowing, pass |
| `--warn` | `#f5a524` | Warning, armed-caution, limit approach |
| `--danger` | `#ff4d4a` | Abort, fault, out of limits |
| `--info` | `#4ea1ff` | Informational, running sequence |
| `--idle` | `#5f6b77` | Closed, inactive, no data |
| `--trace` | `#8ab4ff` | Nominal single trace on graphs |
| `--series-1…6` | `#8ab4ff #4fd1d9 #f0b323 #e879f9 #a3e635 #fb923c` | Overlaid traces, in order |
| `--lox` / `--fuel` / `--gn2` | `#4ea1ff` / `#ff7a59` / `#5cb87a` | P&ID fluids only (GN2 green is a muted sage, distinct from `--ok`) |

Each state has a `-bg` companion at ~12% (`color-mix`). Gold and state colours are
`--accent` no longer: `config.ui.accent` is ignored by the new chrome.

### Light

Same tokens, inverted: `--bg #f4f6f8`, `--surface #ffffff`, `--surface-2 #f7f9fa`,
`--surface-3 #eceff2`, `--border #dde2e7`, `--border-strong #c3cbd3`, `--text #0e1419`,
`--text-muted #4a5560`, `--text-faint #7d8893`; gold darkens to `#b7840a`, states darken
one step for contrast.

## 4. Shape

| Token | Value | Use |
|---|---|---|
| `--radius-sm` | `2px` | Buttons, inputs, chips |
| `--radius` | `3px` | Cards, tiles, panels |
| `--radius-lg` | `4px` | Modals, popovers |

No pills, no shadows on in-page elements (only modals/popovers get `--shadow-lg`).
Lines are 1px; P&ID line art is 1.25px.

**The ERPL cut.** A 45° chamfer taken from the angled stroke in the ERPL mark:
`clip-path: polygon(0 0, 100% 0, 100% calc(100% - 8px), calc(100% - 8px) 100%, 0 100%)`
(`--cut: 8px`). It is ERPL's signature and lives in the header and ABORT only: the brand
plate, the end plate (clock + icons), the page tabs, the header buttons, the ARMED plate,
and ABORT. Never on in-page cards or panels.

## 5. Components

- **Header (48px), one integrated band.** Brand plate (`--hdr-brand`, the top layer) overlapping a slate
  plate (`--hdr-plate`) that holds the page tabs as full-height slanted segments split by thin `--hdr-line` diagonals; the
  active tab is filled with the page tone, gold along its top, and drops into the page. The
  plate breaks on the same slant into a recessed well (`--bg`) holding the readouts
  (eyebrow over value, state colour as text), split by 1px seams on the same slope as the
  tabs' (never vertical hairlines); the LOG tray's plates lean on it too. The STATE block closes the well: slate when
  safe, solid `--danger` when armed, with ARM/DISARM as raised plates (`--hdr-raise`). The
  ALERTS card sits immediately left of STATE (see below). The
  plate resumes with the clock and the icon buttons in equal slanted segments. One slope
  everywhere (`--slope`). Every live number sits in a fixed `ch`-width slot with tabular
  numerals, so nothing shifts as it grows.
- **Alerts card (header, replaces the old bottom tray).** A `--hdr-plate` segment entered on
  the well's slant, running on under STATE. "Alerts" eyebrow over two indicators: a solid
  triangle in `--warn` counting minor alerts, a solid diamond in `--danger` counting major
  ones (shape as well as colour), each with its count to the right in a 2ch slot. At zero
  both are `--text-faint` with the shape at 45%. While an un-muted, undismissed major is
  active the diamond flashes hard on/off (solid `--danger` plate, white glyph; held solid
  under `prefers-reduced-motion`) — the one animation allowed here, because the stand is
  moving. Muted: a speaker-slash glyph and MUTED in the eyebrow; counts stay. Alerts off in
  config: "· OFF" and the indicators at half opacity. Hover (with a short close delay),
  focus or tap opens a popover hung from the body under the header (`--surface`,
  `--radius-lg`, `--shadow-lg`) listing that level's rows (tag, name/message, value, bound,
  age, ✕) tinted in the state colour; dismissed rows stay listed at 45% opacity. MUTE ALL /
  UNMUTE (operators only) and SHOW ALL sit in its footer. Never gold: gold is focus only.
- **Warnings terminal (P&ID sidebar).** Takes the event log's slot on the P&ID only (the
  Overview keeps its log). Section eyebrow "Warnings", MUTED / OFF beside it, and the card's
  triangle and diamond counts at the right. Below, a `--bg` well with a `--border` hairline
  (the log's) lists every active alert, majors first then oldest: the popover's rows, folded
  onto three lines (shape, tag, value, ✕ / name or message / bound, age), tinted in the state
  colour, dismissed at 45%. Empty: a faint "No active warnings". MUTE ALL / UNMUTE and SHOW
  ALL sit under the well, the same actions as the popover's. Grows to fill the column and
  scrolls inside itself. Never gold except focus.
- **Buttons.** Neutral: `--surface-2` fill, `--border-strong` edge, `--text`. Primary
  actions are neutral too; only destructive/abort buttons carry `--danger`.
- **Graph (Data page).** No card: a plot sits on the page under its group heading,
  separated by space. Title row: line swatch, name, faint tag, live value + unit right.
  Thin line in the channel's chosen colour (default `--trace`; presets `--series-2…6` or a
  custom hex, set in Customize). The plot (`spark.js` `drawTraces`): no grid behind the
  trace. 2–4 value labels at round values (1/2/2.5/5 steps, by height), right-aligned in a
  left gutter (9px `--text-faint`, gutter in 8px steps so the trace never twitches); time
  labels counted back from now (≤ 5 per window: 2s, 10s, 15s, 30s, 1m), "−20s … now", in
  an 11px strip under plots ≥ 60px tall; `--border-strong` axis lines along the bottom
  and the value gutter. Hairlines snap to device pixels at any devicePixelRatio and tab zoom. No fill.
  Warn/danger recolour the line and value. Min/max in tooltip. Telemetry rows and compact
  lines stay bare sparklines.
  **Bang-bang deadband:** while a loop is enabled (a bang-bang controller on its DAQ PT or
  its board PT, or the GN2 loop), that PT's plot shades setpoint ± deadband (the applied
  values, not unsaved edits) at 10% `--info` with 60% hairline edges, and the y-range takes
  the band in. A combined graph whose lines carry different bands shades each in its line
  colour; a PT watched by two enabled loops gets none. Never gold.
  Combined graphs (drag one plot onto another in Customize, or **+**): the title row
  becomes a legend, one entry per channel with its own colour; same units share the left
  axis, a second unit gets the right axis. Uncoloured channels auto-take distinct series.
- **Control card.** Name, then the state as one large unambiguous control (OPEN in `--ok`
  tint, CLOSED neutral). Tag and diagnostics (current draw, channel) in one faint line.
- **Section label.** Eyebrow + count; no coloured squares or left accent bars.
- **Overview (index.html).** Nothing scrolls: five columns laid out for a 1920 x 1032
  content area and zoomed as one to the window (like the sidebar's fit); only the logs and
  the timer list scroll inside themselves. Left to right: OP rail | VALVES + SENSORS |
  timers, then the event log, notifications and the PANDA tap | bang-bang | ABORT, then
  sequences, then system status. Columns are split by `--border` hairlines, no cards. OP rail: circles joined by 8px
  bars, centre to centre; complete = solid `--text` circle and filled bar; in progress =
  enlarged `--gold` ring (gold = "where you are"); not started = `--text` outline, bar
  outline in `--border-strong`; the OPs share the rail's full height (bars stretch), and only
  shrink, then scroll, when there are too many; the gear toggles
  configure mode (inline names, +/−). Tables: eyebrow heads, group sub-header rows, 22px
  rows on `--border` lines, no zebra, values in a fixed `valueWidthCh` slot with tabular
  numerals. Valve row: 4 x 14 colour tag (the valve's `color`, `--idle` when unset) and
  channel, name, tag, energized, current, then the state as the click-to-command control
  at the end (CLOSED neutral, OPEN `--ok` tint, bang-bang `--warn`). Sensors flow into two
  side-by-side tables split at a group boundary; status words in their state colour.
- **Timers & leak checks** (`timers.js`). Overview: a section at the top of the log column
  (top, so the presets never move), "Timers · n" eyebrow with a + (same as T). Under it a
  "Leak check" eyebrow and one `.btn.sm` per `ui.leakChecks` preset (label only, hidden when
  its PT is not in the config); one click starts a stopwatch on that PT. Cards stack below;
  past four they scroll inside the list and the event log gives up the height. Every other
  page: the same cards (same localStorage list) in a floating, draggable dock whose grip is
  a header plate (`--hdr-plate` on `--hdr-line`, eyebrow text). Card: a `--surface-2` plate
  on a `--border-strong` hairline, like an alert row; name 600, face 24px 600 tabular, PT
  line (tag 700, start → now) and Δ / rate in its direction colour (fall `--warn`, rise
  `--info`, flat `--ok`). Paused: face `--text-faint`. Expired countdown: the minor alert's
  warn tint and a warn face. Shadow only on the floating dock. ✕ deletes at once, no confirm.
- **Notifications log** (Overview). A short log (96px) under the event log: time, the
  kind's shape, the message, error text in `--danger` and warn in `--warn`. On the Overview
  every toast lands here instead of floating; errors also flash in the stack for 2.5s, since
  an error nearly always answers the click the operator just made. CLEAR empties it.
- **Toasts** (every other page). Bottom-left, stacked upwards, click-through
  (`pointer-events: none`) so a toast never takes a control's click. Each is a header plate
  (`--hdr-plate`, `--hdr-line` edge, `--shadow-lg`) with the alerts' shapes in front:
  diamond `--danger` error, triangle `--warn` warn, circle `--ok` ok, bar `--info` info;
  error and warn also tint the plate. No slide-in; they fade out.
- **Bang-bang card** (Overview and the sidebar). No box: cards are split by a hairline.
  Name `--fs-lg` 600 with BUS and TARE right; the board's pressure is the hero (30px, 600,
  fixed slot) with the loop state as a word in its state colour; every setting in one
  three-column grid of eyebrow-labelled boxes, the abort threshold shown read-only; then
  the checks, pending status + PUSH CONFIG, the enable switch, VENT / ABORT SIDE. Never
  folded on the Overview, where it is drawn a size up (42px hero, larger boxes and buttons)
  to use the column's height; the sidebar keeps its collapse. The GN2 card (`gn2-card.js`)
  is the same card: GROUND in the BUS slot, a PT row under the hero, the overpressure close
  in the abort slot, and APPLY where PUSH CONFIG sits.
- **COPV Press and GOX purge windows.** Floating windows (`.press-win`): a drag grip (title,
  step count, ⚙ ✕) over a body that *is* a bang-bang card (`.bb-card`, built with
  `bbField` from `gn2-card.js`). Same order: hero reading with the state word, the
  cross-check line, the track, the eyebrow grid (a faint `.bb-f-sub` note under a field
  where it has live time left), then the status line with the primary action
  (Proceed / Start / Turn On) right where PUSH CONFIG sits, then STOP / VENT in the
  overrides row.
- **Config.** Each region is its own surface: list pane `--surface`, editing canvas `--bg`
  with a `--border-strong` frame, inspector `--surface-2`, each with a 32px header band
  (`--surface-3`, eyebrow title). The region you are typing in gets the gold focus edge.
- **P&ID.** Mitred 1.25px line art, `--text-muted` at rest, fluid colour only on wetted
  lines that are live. No internal tank details (diffusers, baffles, dip tubes). Valves
  are a bowtie: filled `--ok` when open, outline `--idle` when closed. Value tiles:
  `--surface-2`, tag eyebrow + value, no border unless out of limits.
