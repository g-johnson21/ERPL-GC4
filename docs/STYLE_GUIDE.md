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

- **Header (48px), one integrated band.** Slate plate (`--hdr-plate`) holding the logo and
  the page tabs as full-height slanted segments split by thin `--hdr-line` diagonals; the
  active tab is filled with the page tone, gold along its top, and drops into the page. The
  plate breaks on the same slant into a recessed well (`--bg`) holding the readouts
  (eyebrow over value, state colour as text). The STATE block closes the well: slate when
  safe, solid `--danger` when armed, with ARM/DISARM as raised plates (`--hdr-raise`). The
  plate resumes with the clock and the icon buttons in equal slanted segments. One slope
  everywhere (`--slope`). Every live number sits in a fixed `ch`-width slot with tabular
  numerals, so nothing shifts as it grows.
- **Buttons.** Neutral: `--surface-2` fill, `--border-strong` edge, `--text`. Primary
  actions are neutral too; only destructive/abort buttons carry `--danger`.
- **Graph (Data page).** No card: a plot sits on the page under its group heading,
  separated by space. Title row: line swatch, name, faint tag, live value + unit right.
  Thin line in the channel's chosen colour (default `--trace`; presets `--series-2…6` or a
  custom hex, set in Customize), 2–3 faint y-axis values on the left, a `--border`
  baseline. No grid, no fill. Warn/danger recolour the line and value. Min/max in tooltip.
- **Control card.** Name, then the state as one large unambiguous control (OPEN in `--ok`
  tint, CLOSED neutral). Tag and diagnostics (current draw, channel) in one faint line.
- **Section label.** Eyebrow + count; no coloured squares or left accent bars.
- **Config.** Each region is its own surface: list pane `--surface`, editing canvas `--bg`
  with a `--border-strong` frame, inspector `--surface-2`, each with a 32px header band
  (`--surface-3`, eyebrow title). The region you are typing in gets the gold focus edge.
- **P&ID.** Mitred 1.25px line art, `--text-muted` at rest, fluid colour only on wetted
  lines that are live. No internal tank details (diffusers, baffles, dip tubes). Valves
  are a bowtie: filled `--ok` when open, outline `--idle` when closed. Value tiles:
  `--surface-2`, tag eyebrow + value, no border unless out of limits.
