/* spark.js — one way to turn a rolling sensor history into a trace.
 *
 * Every trend on the station reads through here: the Data page's card
 * sparklines, the telemetry table's inline trends, the value tiles pinned to
 * the P&ID, and the P&ID hover card. They share the slicing and decimation so
 * a 5-minute window at 50 Hz (15,000 samples) costs the same to draw as a
 * 10-second one: the window is found by binary search, and the samples inside
 * it are folded into at most one min/max pair per horizontal pixel.
 *
 * Min/max rather than averaging or striding, because the trace has to keep
 * the spike. A 30 ms pressure transient is exactly the thing an operator is
 * looking at a trend to catch, and a stride of 12 samples steps right over it.
 */
import { tabZoom } from './tab-zoom.js';

/** The time-window chips offered wherever a trace can be re-scaled. */
export const WINDOWS = [
  { s: 10, label: '10s' },
  { s: 30, label: '30s' },
  { s: 60, label: '1m' },
  { s: 120, label: '2m' },
  { s: 300, label: '5m' },
];

/** The longest window above; the history buffer is sized to hold it. */
export const MAX_WINDOW_S = Math.max(...WINDOWS.map((w) => w.s));

/** Index of the first sample at or after `t` (binary search; `t` is sorted). */
function firstAtOrAfter(times, t) {
  let lo = 0, hi = times.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (times[mid] < t) lo = mid + 1; else hi = mid;
  }
  return lo;
}

/**
 * The raw sample nearest to time `t`, or null. Read from the series itself
 * rather than the decimated trace, so a hover reports a reading that was
 * actually taken and not the extreme of whatever bucket it fell in.
 */
export function sampleAt(series, t) {
  if (!series || !series.t.length) return null;
  const i = firstAtOrAfter(series.t, t);
  const j = i > 0 && (i >= series.t.length || t - series.t[i - 1] < series.t[i] - t) ? i - 1 : i;
  return { t: series.t[j], v: series.v[j] };
}

/**
 * The last `seconds` of a series, decimated to at most `buckets` min/max
 * pairs. Returns null when there is not enough to draw a line.
 *
 * The time axis is anchored to `now` rather than to the newest sample, so a
 * channel that has stopped reporting visibly stops short of the right edge
 * instead of stretching its last reading across the whole window.
 */
export function windowed(series, seconds, buckets, now = Date.now()) {
  if (!series || series.t.length < 2) return null;
  const t0 = now - seconds * 1000;
  const start = Math.max(0, firstAtOrAfter(series.t, t0) - 1);
  const n = series.t.length - start;
  if (n < 2) return null;

  const pts = [];
  let lo = Infinity, hi = -Infinity;
  const nb = Math.max(1, Math.floor(buckets));
  const span = seconds * 1000;

  if (n <= nb * 2) {
    for (let i = start; i < series.t.length; i++) {
      const v = series.v[i];
      pts.push([(series.t[i] - t0) / span, v]);
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
  } else {
    // One bucket per slice of time. Emitting the min and the max in the order
    // they occurred keeps a rising edge rising.
    let b = -1, bMin, bMax, tMin, tMax;
    const flush = () => {
      if (b < 0) return;
      if (tMin <= tMax) { pts.push([tMin, bMin], [tMax, bMax]); } else { pts.push([tMax, bMax], [tMin, bMin]); }
    };
    for (let i = start; i < series.t.length; i++) {
      const x = (series.t[i] - t0) / span;
      const v = series.v[i];
      const bi = Math.min(nb - 1, Math.max(0, Math.floor(x * nb)));
      if (bi !== b) {
        flush();
        b = bi; bMin = bMax = v; tMin = tMax = x;
      } else {
        if (v < bMin) { bMin = v; tMin = x; }
        if (v > bMax) { bMax = v; tMax = x; }
      }
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
    flush();
  }
  return pts.length >= 2 ? { pts, lo, hi } : null;
}

/**
 * Vertical range for a window: the data, padded, with a floor so a flat
 * channel reads as a flat line and not as amplified noise.
 */
export function yRange(lo, hi) {
  const pad = Math.max((hi - lo) * 0.12, Math.abs(hi) * 0.005, 0.5);
  return { lo: lo - pad, hi: hi + pad };
}

/**
 * SVG path data for a trace inside a w×h box whose top-left is (x, y).
 * Used by the P&ID tiles, which live inside the drawing's own SVG.
 */
export function tracePath(series, seconds, w, h, x = 0, y = 0, now = Date.now()) {
  const win = windowed(series, seconds, Math.max(8, w / 1.5), now);
  if (!win) return '';
  const { lo, hi } = yRange(win.lo, win.hi);
  const span = hi - lo || 1;
  let d = '';
  for (let i = 0; i < win.pts.length; i++) {
    const [fx, v] = win.pts[i];
    const px = x + Math.max(0, fx) * w;
    const py = y + h - ((v - lo) / span) * h;
    d += `${i ? 'L' : 'M'}${px.toFixed(1)},${py.toFixed(1)}`;
  }
  return d;
}

/**
 * Draw a trace onto a canvas, sized to its CSS box at device resolution.
 *
 * options:
 *   color   stroke colour (a resolved CSS colour, not a var()); default --trace
 *   fill    true to tint under the trace (reserved for out-of-limit channels)
 *   grid    colour for a single dashed midline, or null for none
 *   axis    colour for right-edge min/max labels, or null for none
 *   yAxis   colour for left-gutter value labels at round values (2–4 by
 *           height, none on a tiny trace), or null
 *   gridlines colour for faint gridlines at those values and at round times
 *           back from now, or null
 *   timeAxis true to label the time gridlines ("−20s" … "now") in a strip
 *           under the plot, on traces tall enough to spare it
 *   baseline colour for a hairline along the bottom of the plot, or null
 *   bands   [{ lo, hi, color, unit? }] shaded value ranges behind the trace
 *           (a bang-bang deadband), with hairline edges; the y-range always
 *           takes them in
 *   markers [{ t, color, label?, dashed? }] vertical lines at absolute times,
 *           drawn behind the trace (valve actuations on the Data page)
 *   cursor  { t } an absolute time to mark with a hairline and a dot on the
 *           sample nearest it
 *
 * Returns the sample under the cursor, or null.
 */
export function drawTrace(canvas, series, seconds, options = {}) {
  return drawTraces(canvas, [{ series, color: options.color }], seconds, options)?.[0] ?? null;
}

/**
 * Round values for gridlines between `lo` and `hi`: the finest 1/2/2.5/5
 * step that puts at most `max` of them inside the range.
 */
export function niceTicks(lo, hi, max = 3) {
  const span = hi - lo;
  if (!(span > 0) || max < 1) return { step: 0, ticks: [] };
  const mag = 10 ** Math.floor(Math.log10(span / max));
  for (const m of [1, 2, 2.5, 5, 10, 20, 25, 50]) {
    const step = m * mag;
    const first = Math.ceil(lo / step - 1e-9);
    const last = Math.floor(hi / step + 1e-9);
    if (last - first + 1 <= max) {
      const ticks = [];
      // Multiplied out rather than accumulated, so 0.1 steps do not drift.
      for (let i = first; i <= last; i++) ticks.push(+(i * step).toPrecision(12));
      return { step, ticks };
    }
  }
  return { step: 0, ticks: [] };
}

/** Time gridlines for a window: seconds back from now, at most five divisions. */
export function timeStep(seconds) {
  return [1, 2, 5, 10, 15, 30, 60, 120, 300].find((s) => seconds / s <= 5) ?? seconds;
}

/** "−20s", "−2m", "now". */
export function fmtAgo(s) {
  if (s <= 0) return 'now';
  return s >= 60 && s % 60 === 0 ? `−${s / 60}m` : `−${s}s`;
}

/**
 * Several traces overlaid on one canvas — a combined graph. Each line is
 * { series, color, unit }. Lines with the same unit share one vertical range,
 * so they can be compared by eye; a second unit gets a range of its own with
 * its labels on the right edge (left: the first unit's). Labels carry their
 * unit when there is more than one. Lines of a third or later unit are scaled
 * to their own range with no labels: their values are in the legend and the
 * hover readout. Gridlines follow the first unit.
 *
 * Takes drawTrace's options (`color` aside). Returns, under a cursor, the
 * sample nearest it on each line (null where a line has none); else null.
 */
export function drawTraces(canvas, lines, seconds, options = {}) {
  if (!canvas || !canvas.isConnected) return null;
  // Device px per CSS px, the tab's own zoom included: the backing store has
  // to match what reaches the screen or every hairline smears over two pixels.
  const k = (window.devicePixelRatio || 1) * tabZoom();
  const w = canvas.clientWidth, h = canvas.clientHeight;
  if (!w || !h) return null;
  if (canvas.width !== Math.round(w * k) || canvas.height !== Math.round(h * k)) {
    canvas.width = Math.round(w * k);
    canvas.height = Math.round(h * k);
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(k, 0, 0, k, 0, 0);
  ctx.clearRect(0, 0, w, h);

  // Hairlines: a whole number of device pixels, centred on one.
  const lw = Math.max(1, Math.round(k));
  const crisp = (v) => (Math.round(v * k - lw / 2) + lw / 2) / k;
  const hline = (x0, x1, y) => { ctx.beginPath(); ctx.moveTo(x0, crisp(y)); ctx.lineTo(x1, crisp(y)); ctx.stroke(); };
  const vline = (x, y0, y1) => { ctx.beginPath(); ctx.moveTo(crisp(x), y0); ctx.lineTo(crisp(x), y1); ctx.stroke(); };
  ctx.lineWidth = lw / k;

  // The time labels take a strip under the plot, only where the plot can spare it.
  const strip = options.timeAxis && h >= 60 ? 11 : 0;
  const ph = h - strip;

  if (options.grid) {
    ctx.strokeStyle = options.grid;
    ctx.setLineDash([2, 3]);
    hline(0, w, ph / 2);
    ctx.setLineDash([]);
  }

  const now = Date.now();
  const t0 = now - seconds * 1000;
  const font = `9px ${cssVar('--font', 'sans-serif')}`;

  // One window per line, one range per unit; a band widens its unit's range
  // so the shading is on the plot whenever the band is.
  const wins = lines.map((l) => windowed(l.series, seconds, w, now));
  const ranges = new Map();
  lines.forEach((l, i) => {
    const win = wins[i];
    if (!win) return;
    const u = l.unit ?? '';
    const r = ranges.get(u);
    if (r) { r.lo = Math.min(r.lo, win.lo); r.hi = Math.max(r.hi, win.hi); } else ranges.set(u, { lo: win.lo, hi: win.hi });
  });
  const bands = (options.bands || []).filter((b) => ranges.has(b.unit ?? lines[0]?.unit ?? ''));
  for (const b of bands) {
    const r = ranges.get(b.unit ?? lines[0]?.unit ?? '');
    r.lo = Math.min(r.lo, b.lo); r.hi = Math.max(r.hi, b.hi);
  }
  for (const [u, r] of ranges) ranges.set(u, yRange(r.lo, r.hi));
  const units = [...ranges.keys()];
  const mixed = units.length > 1;
  const yIn = (r) => (v) => ph - ((v - r.lo) / (r.hi - r.lo || 1)) * ph;

  // Value labels sit in gutters, right-aligned against the gridline they
  // name. A gutter is sized from its labels in steps of 8px, so the trace
  // does not twitch as digits change.
  const nTicks = options.yAxis && units.length ? (ph >= 100 ? 4 : ph >= 44 ? 3 : ph >= 24 ? 2 : 0) : 0;
  const ticksFor = (u) => {
    if (!nTicks || u === undefined) return [];
    const r = ranges.get(u);
    const { step, ticks } = niceTicks(r.lo, r.hi, nTicks);
    const dp = Math.min(3, decimals(step));
    const y = yIn(r);
    return ticks.map((v, i) => ({ v, y: y(v), text: v.toFixed(dp) + (mixed && i === ticks.length - 1 && u ? ` ${u}` : '') }));
  };
  const left = ticksFor(units[0]);
  const right = mixed ? ticksFor(units[1]) : [];
  ctx.font = font;
  const gutter = (ts) => (ts.length ? Math.ceil((Math.max(...ts.map((t) => ctx.measureText(t.text).width)) + 6) / 8) * 8 : 0);
  const ox = gutter(left);
  const rg = gutter(right);
  canvas.plotLeft = ox;
  canvas.plotRight = rg;
  const pw = Math.max(10, (options.axis ? w - 34 : w) - ox - rg);
  const tx = (t) => ox + ((t - t0) / (seconds * 1000)) * pw;

  if (options.gridlines) {
    ctx.strokeStyle = options.gridlines;
    // A gridline on the baseline would only thicken it.
    for (const t of left) if (t.y < ph - 2) hline(ox, ox + pw, t.y);
    const ts = timeStep(seconds);
    for (let s = ts; s < seconds; s += ts) vline(tx(now - s * 1000), 0, ph);
  }
  if (strip) {
    ctx.fillStyle = options.yAxis || options.gridlines || cssVar('--text-faint');
    ctx.font = font;
    ctx.textBaseline = 'bottom';
    const ts = timeStep(seconds);
    for (let s = 0; s <= seconds; s += ts) {
      ctx.textAlign = s === 0 ? 'right' : s === seconds ? 'left' : 'center';
      ctx.fillText(fmtAgo(s), tx(now - s * 1000), h);
    }
  }
  if (options.baseline) {
    ctx.strokeStyle = options.baseline;
    hline(ox, ox + pw, ph - lw / k / 2);
    // The vertical axis, along the value gutter (and the right one, if two units share the plot).
    if (ox) vline(ox, 0, ph);
    if (rg) vline(ox + pw, 0, ph);
  }
  const drawLabels = (ts, x, align) => {
    ctx.fillStyle = options.yAxis;
    ctx.textAlign = align;
    ctx.textBaseline = 'middle';
    // Kept inside the plot: a gridline at the very top labels just under it.
    for (const t of ts) ctx.fillText(t.text, x, Math.min(ph - 5, Math.max(5, t.y)));
  };
  drawLabels(left, ox - 4, 'right');
  drawLabels(right, w - rg + 4, 'left');

  // Bands behind everything that is data: a faint fill and hairline edges.
  for (const b of bands) {
    const y = yIn(ranges.get(b.unit ?? lines[0]?.unit ?? ''));
    const yTop = Math.max(0, y(b.hi)), yBot = Math.min(ph, y(b.lo));
    if (yBot <= yTop) continue;
    ctx.fillStyle = b.color;
    ctx.globalAlpha = 0.1;
    ctx.fillRect(ox, yTop, pw, yBot - yTop);
    ctx.globalAlpha = 0.6;
    ctx.strokeStyle = b.color;
    if (y(b.hi) >= 0) hline(ox, ox + pw, y(b.hi));
    if (y(b.lo) <= ph) hline(ox, ox + pw, y(b.lo));
    ctx.globalAlpha = 1;
  }

  // Markers go down before the early return: a valve that cycled on a
  // channel with no data yet is still worth seeing on it.
  if (options.markers?.length) {
    ctx.font = font;
    ctx.textBaseline = 'top';
    ctx.textAlign = 'left';
    for (const m of options.markers) {
      const x = tx(m.t);
      if (x < ox || x > ox + pw) continue;
      ctx.strokeStyle = withAlpha(m.color, 0.75);
      ctx.setLineDash(m.dashed ? [3, 2] : []);
      vline(x, 0, ph);
      // A label on a trace too short to hold one would only cover it.
      if (m.label && ph >= 24) {
        ctx.fillStyle = m.color;
        ctx.fillText(m.label, Math.min(x + 2, ox + pw - ctx.measureText(m.label).width), 1);
      }
    }
    ctx.setLineDash([]);
  }

  if (!ranges.size) return null;
  const px = (p) => ox + Math.max(0, p[0]) * pw;
  const yOf = (l) => yIn(ranges.get(l.unit ?? ''));

  lines.forEach((l, i) => {
    const win = wins[i];
    if (!win) return;
    const y = yOf(l);
    const color = l.color || cssVar('--trace');
    if (options.fill) {
      ctx.beginPath();
      ctx.moveTo(px(win.pts[0]), y(win.pts[0][1]));
      for (const p of win.pts) ctx.lineTo(px(p), y(p[1]));
      ctx.lineTo(px(win.pts[win.pts.length - 1]), ph);
      ctx.lineTo(px(win.pts[0]), ph);
      ctx.closePath();
      const g = ctx.createLinearGradient(0, 0, 0, ph);
      g.addColorStop(0, withAlpha(color, 0.22));
      g.addColorStop(1, withAlpha(color, 0));
      ctx.fillStyle = g;
      ctx.fill();
    }
    ctx.beginPath();
    ctx.moveTo(px(win.pts[0]), y(win.pts[0][1]));
    for (const p of win.pts) ctx.lineTo(px(p), y(p[1]));
    ctx.strokeStyle = color;
    ctx.lineWidth = options.lineWidth ?? 1;
    ctx.lineJoin = 'round';
    ctx.stroke();
  });
  ctx.lineWidth = lw / k;

  if (options.axis) {
    const { lo, hi } = ranges.get(units[0]);
    ctx.font = font;
    ctx.fillStyle = options.axis;
    ctx.textAlign = 'right';
    ctx.textBaseline = 'top';
    ctx.fillText(fmtAxis(hi), w, 1);
    ctx.textBaseline = 'bottom';
    ctx.fillText(fmtAxis(lo), w, ph - 1);
  }

  if (!options.cursor) return null;
  const samples = lines.map((l, i) => {
    const s = wins[i] && sampleAt(l.series, options.cursor.t);
    return s && s.t >= t0 ? s : null;
  });
  const first = samples.find(Boolean);
  if (!first) return samples;
  ctx.strokeStyle = options.cursor.color || withAlpha(lines[0].color || cssVar('--trace'), 0.5);
  vline(Math.max(ox, tx(first.t)), 0, ph);
  samples.forEach((s, i) => {
    if (!s) return;
    ctx.fillStyle = lines[i].color || cssVar('--trace');
    ctx.beginPath();
    ctx.arc(crisp(Math.max(ox, tx(s.t))), Math.min(ph - 2, Math.max(2, yOf(lines[i])(s.v))), 2.5, 0, Math.PI * 2);
    ctx.fill();
  });
  return samples;
}

/** Decimal places a tick step needs: 0.25 → 2, 5 → 0. */
function decimals(step) {
  const s = String(+step.toPrecision(6));
  return s.includes('e-') ? 3 : s.includes('.') ? s.split('.')[1].length : 0;
}

function fmtAxis(v) {
  const a = Math.abs(v);
  return a >= 1000 ? v.toFixed(0) : a >= 10 ? v.toFixed(1) : v.toFixed(2);
}

/** Resolve a CSS custom property on :root to its current value. */
export function cssVar(name, fallback = '') {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback;
}

/** Trace colour for a channel status: quiet ink when nominal, signal otherwise. */
export function statusColor(status) {
  if (status === 'danger') return cssVar('--danger');
  if (status === 'warn') return cssVar('--warn');
  return cssVar('--trace');
}

function withAlpha(color, alpha) {
  const m = /^#?([0-9a-f]{6})$/i.exec(color.trim());
  if (!m) return color;
  const n = parseInt(m[1], 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${alpha})`;
}

/**
 * Build a row of window chips. `onPick(seconds)` fires on change; the chip
 * for `current` starts active. Returns the element.
 */
export function windowChips(el, current, onPick, title = 'Trend window') {
  const row = el('div.win-chips', { role: 'group', 'aria-label': title, title });
  for (const w of WINDOWS) {
    row.append(el('button', {
      type: 'button',
      class: w.s === current ? 'active' : '',
      dataset: { s: String(w.s) },
      text: w.label,
      onclick: (e) => {
        for (const b of row.children) b.classList.toggle('active', b === e.currentTarget);
        onPick(w.s);
      },
    }));
  }
  return row;
}
