/* util.js — DOM helpers, formatting, icons, toasts, confirm dialogs. */

export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

/**
 * el('div.foo#bar', {attrs}, ...children)
 *
 * Tag, classes and id may appear in any order — 'span.clock#id' and
 * 'span#id.clock' are equivalent. Tag defaults to div.
 */
export function el(spec, attrs = {}, ...children) {
  const tagMatch = /^[a-zA-Z][a-zA-Z0-9-]*/.exec(spec);
  const tag = tagMatch ? tagMatch[0] : 'div';
  const classes = [];
  let id = null;
  for (const [, sigil, name] of spec.slice(tag.length).matchAll(/([#.])([^#.]+)/g)) {
    if (sigil === '#') id = name;
    else classes.push(name);
  }

  const node = document.createElement(tag);
  if (id) node.id = id;
  if (classes.length) node.className = classes.join(' ');

  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') node.className += ' ' + v;
    else if (k === 'html') node.innerHTML = v;
    else if (k === 'text') node.textContent = v;
    // A `value` attribute does nothing on a textarea (its content is a child
    // text node) so set the property instead. Same path for input keeps the
    // two consistent. <option value> stays an attribute, which is correct.
    else if (k === 'value' && (tag === 'textarea' || tag === 'input')) node.value = v;
    else if (k === 'style' && typeof v === 'object') {
      for (const [prop, val] of Object.entries(v)) {
        // Custom properties must go through setProperty; plain assignment
        // to node.style['--x'] is silently ignored.
        if (prop.startsWith('--')) node.style.setProperty(prop, String(val));
        else node.style[prop] = val;
      }
    }
    else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'dataset') Object.assign(node.dataset, v);
    else node.setAttribute(k, v === true ? '' : v);
  }

  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

export function clear(node) { while (node.firstChild) node.removeChild(node.firstChild); }

// ------------------------------------------------------------- formatting --

export function fmtValue(v, decimals = 1) {
  if (v === null || v === undefined || !Number.isFinite(v)) return '––––';
  return v.toFixed(decimals);
}

/**
 * Rate of change, as it appears beside a reading: `▲ 12.4 psi/s`.
 *
 * Returns { text, dir } where dir is 'up' | 'down' | 'flat'. "Flat" is not
 * zero — it is anything inside a small band of the sensor's own span, because
 * a least-squares slope on a noisy transducer never sits exactly at zero and
 * an arrow that flickers between ▲ and ▼ on a still tank is worse than none.
 *
 * `compact` drops the unit name and leaves `▲ 12.4/s`, for places where the
 * units are already printed on the same line and repeating them would push
 * the number out of the box.
 */
/**
 * Solenoid coil current, in whatever unit makes the number legible.
 *
 * These span four orders of magnitude on a real board: an idle channel sits
 * around 0.4 mA of sense-resistor leakage, an energized coil pulls several
 * hundred. Formatted as amps to two decimals -- which is what this used to do
 * -- every idle channel renders as a frozen "0.00 A", so a live board looks
 * identical to a dead one and nothing ever appears to update.
 *
 *   0.00049 A -> "0.49 mA"     idle, and visibly jittering
 *   0.62 A    -> "620 mA"      coil pulled in
 *   1.2 A     -> "1.20 A"      inrush
 */
/**
 * Compare a valve's MEASURED coil current against what was commanded.
 *
 *   'off'      de-energized, as commanded
 *   'on'       energized, as commanded
 *   'fault'    the coil is not doing what it was told
 *   'unknown'  no current sense on this channel, so nothing is claimed
 *
 * The comparison is against COIL state, not flow state, and that distinction
 * is the whole correctness of this function. A normally-open valve is
 * energized to CLOSE, so a NO vent sitting open is correctly de-energized.
 * Comparing against flow state would mark every normally-open valve on the
 * stand as faulted, permanently — which is the fastest possible way to teach
 * an operator to ignore the indicator.
 *
 * 'unknown' is distinct from 'off' on purpose: "measured, de-energized" and
 * "not measured" are different claims, and only one of them is evidence.
 */
export function coilState(valve, commandedState, dc) {
  if (!dc || typeof dc.energized !== 'boolean') return 'unknown';
  // A controller that checks its own coils (the cRIO) reports a fault it has
  // already waited out the settling time for; that outranks this comparison.
  if (dc.fault) return 'fault';
  const shouldEnergize = valve.normallyOpen
    ? commandedState === 'closed'
    : commandedState === 'open';
  if (dc.energized !== shouldEnergize) return 'fault';
  return dc.energized ? 'on' : 'off';
}

export function fmtCurrent(amps) {
  if (!Number.isFinite(amps)) return '--';
  const a = Math.abs(amps);
  if (a >= 1) return `${amps.toFixed(2)} A`;
  // Below 10 mA the reading is leakage, and its last digits are the only sign
  // the channel is alive at all -- so that is exactly where precision goes.
  if (a >= 0.01) return `${(amps * 1000).toFixed(0)} mA`;
  return `${(amps * 1000).toFixed(2)} mA`;
}

/**
 * The time base a channel's rate is quoted in.
 *
 * Pressure is per MINUTE. What an operator actually reads a PT's slope for is
 * tank decay during a leak check, and psi/s renders a 30 psi/min leak as
 * "0.5" — a number that looks like noise sitting next to a reading in the
 * hundreds. Everything else stays per second: thrust and chamber temperature
 * are read during a burn, where a per-minute figure would be nonsense.
 */
export function rateBasis(sensor) {
  return sensor?.kind === 'pressure'
    ? { factor: 60, per: '/min' }
    : { factor: 1, per: '/s' };
}

export function fmtRate(rate, sensor, { compact = false } = {}) {
  const basis = rateBasis(sensor);
  const per = compact ? basis.per : ` ${sensor.units}${basis.per}`;
  if (rate === null || rate === undefined || !Number.isFinite(rate)) {
    return { text: `––${per}`, dir: 'flat' };
  }
  // The flat band stays a PHYSICAL threshold — 0.05 % of full scale per
  // second — and is judged on the unscaled slope. Only the printed magnitude
  // changes with the time base, so switching a channel to psi/min does not
  // start it flickering between ▲ and ▼ on a still tank.
  const span = Math.abs((sensor.max ?? 1) - (sensor.min ?? 0)) || 1;
  const deadband = span * 0.0005;
  const dir = rate > deadband ? 'up' : rate < -deadband ? 'down' : 'flat';
  const arrow = dir === 'up' ? '▲' : dir === 'down' ? '▼' : '–';
  const magnitude = Math.abs(rate * basis.factor).toFixed(sensor.decimals ?? 1);
  return { text: `${arrow} ${magnitude}${per}`, dir };
}

export function fmtDuration(seconds) {
  if (!Number.isFinite(seconds)) return '0:00';
  const s = Math.max(0, Math.floor(seconds));
  const m = Math.floor(s / 60);
  return `${m}:${String(s % 60).padStart(2, '0')}`;
}

/** A count in at most 5 characters: 999, 9.99k, 99.9k, 999k, 9.99M. */
export function fmtCount(n) {
  if (!Number.isFinite(n)) return '0';
  if (n < 1000) return String(n);
  if (n < 999500) return `${(n / 1e3).toFixed(n < 9995 ? 2 : n < 99950 ? 1 : 0)}k`;
  return `${(n / 1e6).toFixed(n < 9995000 ? 2 : n < 99950000 ? 1 : 0)}M`;
}

/** A size in at most 8 characters (the header's slot): 999 B, 999.9 KB, 9.99 MB, 99.9 MB, 9.99 GB. */
export function fmtBytes(n) {
  if (!Number.isFinite(n)) return '0 B';
  if (n < 1000) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n / 1024, i = 0;
  // Step up before a value would print as 1000 or more.
  while (v >= 999.95 && i < units.length - 1) { v /= 1024; i++; }
  return `${v.toFixed(i === 0 || v >= 10 ? 1 : 2)} ${units[i]}`;
}

/**
 * A span of time as an operator reads it off a card: 4.2 s, 38 s, 3m 05s,
 * 2h 14m. Tenths only under ten seconds, where they are the part moving.
 */
export function fmtElapsed(ms) {
  if (!Number.isFinite(ms)) return '––';
  const secs = Math.max(0, ms) / 1000;
  if (secs < 10) return `${secs.toFixed(1)} s`;
  if (secs < 60) return `${Math.floor(secs)} s`;
  if (secs < 3600) return `${Math.floor(secs / 60)}m ${String(Math.floor(secs % 60)).padStart(2, '0')}s`;
  return `${Math.floor(secs / 3600)}h ${String(Math.floor((secs % 3600) / 60)).padStart(2, '0')}m`;
}

/** A stopwatch face: 0:07.3, 12:04.9, 1:02:33. */
export function fmtStopwatch(ms) {
  const t = Math.max(0, Math.floor(ms / 100));
  const tenths = t % 10;
  const s = Math.floor(t / 10) % 60;
  const m = Math.floor(t / 600) % 60;
  const h = Math.floor(t / 36000);
  const pad = (n) => String(n).padStart(2, '0');
  return h ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}.${tenths}`;
}

export function fmtClock(ms) {
  const d = new Date(ms);
  return d.toTimeString().slice(0, 8);
}

export function fmtTimeMs(ms) {
  const d = new Date(ms);
  return d.toTimeString().slice(0, 8) + '.' + String(d.getMilliseconds()).padStart(3, '0');
}

// ------------------------------------------------------------------ icons --

const ICON_PATHS = {
  grid: '<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/>',
  schematic: '<circle cx="6" cy="6" r="2.5"/><circle cx="18" cy="18" r="2.5"/><path d="M6 8.5V15a3 3 0 0 0 3 3h6.5"/><path d="M8.5 6H15a3 3 0 0 1 3 3v6.5"/>',
  gauge: '<path d="M12 14a2 2 0 1 0 0-4 2 2 0 0 0 0 4z"/><path d="M13.4 10.6 19 5"/><path d="M3.5 18a9 9 0 1 1 17 0"/>',
  sliders: '<path d="M4 6h10M18 6h2M4 12h2M10 12h10M4 18h10M18 18h2"/><circle cx="16" cy="6" r="2"/><circle cx="8" cy="12" r="2"/><circle cx="16" cy="18" r="2"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>',
  moon: '<path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/>',
  lock: '<rect x="4" y="10" width="16" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/>',
  unlock: '<rect x="4" y="10" width="16" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 7.7-1.4"/>',
  play: '<path d="M7 4.5v15l12-7.5z" fill="currentColor" stroke="none"/>',
  stop: '<rect x="6" y="6" width="12" height="12" rx="1.5" fill="currentColor" stroke="none"/>',
  record: '<circle cx="12" cy="12" r="7" fill="currentColor" stroke="none"/>',
  download: '<path d="M12 3v12"/><path d="m7 11 5 5 5-5"/><path d="M4 20h16"/>',
  refresh: '<path d="M20 11A8 8 0 0 0 6.3 6.3L4 8.5"/><path d="M4 4v4.5h4.5"/><path d="M4 13a8 8 0 0 0 13.7 4.7L20 15.5"/><path d="M20 20v-4.5h-4.5"/>',
  panel: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M15 4v16"/>',
  save: '<path d="M5 4h11l3 3v13H5z"/><path d="M8 4v5h7V4M8 20v-6h8v6"/>',
  warning: '<path d="M12 4 2.5 20h19z"/><path d="M12 10v4M12 17.5v.5"/>',
  zoom: '<circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/>',
  eye: '<path d="M2 12s3.6-6.5 10-6.5S22 12 22 12s-3.6 6.5-10 6.5S2 12 2 12z"/><circle cx="12" cy="12" r="2.8"/>',
  eyeOff: '<path d="M2 12s3.6-6.5 10-6.5S22 12 22 12s-3.6 6.5-10 6.5S2 12 2 12z"/><circle cx="12" cy="12" r="2.8"/><path d="M4 3.5 20 20.5"/>',
  pause: '<rect x="6.5" y="5" width="4" height="14" rx="1" fill="currentColor" stroke="none"/><rect x="13.5" y="5" width="4" height="14" rx="1" fill="currentColor" stroke="none"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  minus: '<path d="M5 12h14"/>',
  gear: '<circle cx="12" cy="12" r="3"/><path d="M12 2.5v3M12 18.5v3M2.5 12h3M18.5 12h3M5.3 5.3l2.1 2.1M16.6 16.6l2.1 2.1M5.3 18.7l2.1-2.1M16.6 7.4l2.1-2.1"/>',
  chevronDown: '<path d="M6 9l6 6 6-6"/>',
  chevronRight: '<path d="M9 6l6 6-6 6"/>',
  chevronLeft: '<path d="M15 6l-6 6 6 6"/>',
  code: '<path d="M8 7 3 12l5 5M16 7l5 5-5 5M13.5 5l-3 14"/>',
  timer: '<circle cx="12" cy="13.5" r="7.5"/><path d="M12 13.5V9.5M9.5 2.5h5M12 2.5V6M18.5 6.5l1.5-1.5"/>',
};

export function icon(name, size = 16) {
  const path = ICON_PATHS[name] || ICON_PATHS.grid;
  return `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor"
     stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${path}</svg>`;
}

// ----------------------------------------------------------------- toasts --

/** Kind shapes, as the alerts card's: shape as well as colour. 24-unit box. */
const TOAST_SHAPES = {
  error: '<path d="M12 1 23 12 12 23 1 12z"/>',
  warn: '<path d="M12 2.5 23 21H1z"/>',
  ok: '<circle cx="12" cy="12" r="9"/>',
  info: '<path d="M8 3h8v18H8z"/>',
};
const toastShape = (kind) => el(`span.toast-shape.${kind in TOAST_SHAPES ? kind : 'info'}`, { html: `<svg viewBox="0 0 24 24" aria-hidden="true">${TOAST_SHAPES[kind] || TOAST_SHAPES.info}</svg>` });

let toastStack = null;
/** The Overview's notifications log, once it has claimed the toasts (toastsInto). */
let toastLog = null;

/**
 * Send toasts into `list` (the Overview's notifications log) instead of the
 * floating stack. Errors still flash in the stack, briefly: an error is
 * nearly always "the thing you just clicked was refused", and the eye is on
 * the click, not on the log.
 */
export function toastsInto(list) { toastLog = list; }

export function toast(message, kind = 'info', ms = 4200) {
  // Nothing to show a toast on outside a browser. bus.js reaches here from
  // code paths the unit tests exercise headlessly, and a missing `document`
  // should not turn "the command was refused" into a ReferenceError.
  if (typeof document === 'undefined') return null;
  if (kind === 'success') kind = 'ok';
  if (toastLog) {
    const atBottom = toastLog.scrollHeight - toastLog.scrollTop - toastLog.clientHeight < 40;
    toastLog.append(el('div.log-line.note-line', { dataset: { kind } },
      el('span.lt', { text: new Date().toTimeString().slice(0, 8) }),
      toastShape(kind),
      el('span.lm', { text: message })));
    while (toastLog.childElementCount > 100) toastLog.firstChild.remove();
    if (atBottom) toastLog.scrollTop = toastLog.scrollHeight;
    if (kind !== 'error') return null;
    ms = Math.min(ms, 2500);
  }
  if (!toastStack) {
    toastStack = el('div.toast-stack');
    document.body.append(toastStack);
  }
  const node = el(`div.toast.${kind}`, { role: 'status' }, toastShape(kind), el('span', { text: message }));
  toastStack.append(node);
  setTimeout(() => {
    node.style.transition = 'opacity .2s';
    node.style.opacity = '0';
    setTimeout(() => node.remove(), 220);
  }, ms);
  return node;
}

// ---------------------------------------------------------------- confirm --

/** Returns a Promise<boolean>. Escape / backdrop click cancels. */
/**
 * A yes/no modal. Resolves true (confirm, or Enter), false (Cancel, Escape, a
 * click outside), or 'alt' when an `altLabel` second answer is given and taken.
 */
export function confirmAction({ title, message, confirmLabel = 'Confirm', danger = false, altLabel = null }) {
  return new Promise((resolve) => {
    const done = (v) => { backdrop.remove(); document.removeEventListener('keydown', onKey); resolve(v); };
    const onKey = (e) => {
      if (e.key === 'Escape') done(false);
      if (e.key === 'Enter') done(true);
    };

    const confirmBtn = el('button.btn', { class: danger ? 'danger' : 'accent', text: confirmLabel, onclick: () => done(true) });
    const backdrop = el('div.modal-backdrop', { onclick: (e) => { if (e.target === backdrop) done(false); } },
      el('div.modal', {},
        el('h2', { text: title }),
        el('p', { text: message }),
        el('div.modal-actions', {},
          el('button.btn.ghost', { text: 'Cancel', onclick: () => done(false) }),
          altLabel ? el('button.btn', { text: altLabel, onclick: () => done('alt') }) : null,
          confirmBtn
        )
      )
    );

    document.body.append(backdrop);
    document.addEventListener('keydown', onKey);
    confirmBtn.focus();
  });
}

/**
 * One text field in a modal. Returns Promise<string|null>; null is a cancel.
 *
 * Enter submits, so naming a log file between attempts is a click and a
 * keystroke rather than a trip to a form.
 */
export function promptAction({ title, message, label, value = '', confirmLabel = 'OK', placeholder = '' }) {
  return new Promise((resolve) => {
    const done = (v) => { backdrop.remove(); document.removeEventListener('keydown', onKey, true); resolve(v); };
    const submit = () => done(input.value.trim() || null);
    const onKey = (e) => {
      // Captured, and stopped: Escape is the ABORT hotkey everywhere else on
      // the page, and a dialog asking for a filename must not be a way to
      // trip the stand.
      if (e.key === 'Escape') { e.stopPropagation(); done(null); }
      if (e.key === 'Enter') { e.stopPropagation(); submit(); }
    };

    const input = el('input', { type: 'text', value, placeholder, style: { width: '100%' } });
    const backdrop = el('div.modal-backdrop', { onclick: (e) => { if (e.target === backdrop) done(null); } },
      el('div.modal', {},
        el('h2', { text: title }),
        message ? el('p', { text: message }) : null,
        label ? el('label.field', { text: label }) : null,
        input,
        el('div.modal-actions', {},
          el('button.btn.ghost', { text: 'Cancel', onclick: () => done(null) }),
          el('button.btn.accent', { text: confirmLabel, onclick: submit })
        )
      )
    );

    document.body.append(backdrop);
    document.addEventListener('keydown', onKey, true);
    input.focus();
    input.select();
  });
}

// ------------------------------------------------------------ shift gate --

/**
 * Guard for every command that makes the stand LESS safe.
 *
 * Opening a valve, arming a bang-bang loop and starting an autosequence all
 * take a held SHIFT; closing, disabling and stopping take a bare click. The
 * asymmetry is the point — a stray click can only ever move the stand toward
 * its safe state, and the one command an operator makes under pressure
 * (make it stop) never costs a modifier.
 *
 * This is a slip guard, not an interlock. The real rules live on the server,
 * which cannot see a keyboard. Turning it off in the config therefore weakens
 * nothing the server enforces — it only removes the extra key a bench operator
 * has to hold while cycling valves all afternoon.
 */
let shiftRequired = true;

/**
 * Set by bootPage from ui.requireShiftToActuate, once config has loaded.
 *
 * A setter rather than reading the bus here: bus.js imports this module, and
 * importing it back would close an import cycle around the toast helper.
 */
export function setShiftRequired(required) {
  shiftRequired = required !== false;
}

export function shiftGate(event, action) {
  if (!shiftRequired || event?.shiftKey) return true;
  toast(`Hold SHIFT and click to ${action}`, 'warn', 2400);
  return false;
}

// ------------------------------------------------------------------ misc --

/**
 * Widest reading a sensor can produce, in characters.
 *
 * Readouts are monospaced, so reserving this many `ch` stops a card or table
 * cell from resizing as the value swings — 4497 -> -297.7 -> 15 must not shove
 * the units label or the neighbouring columns around during a test.
 */
export function valueWidthCh(sensor) {
  const decimals = sensor.decimals ?? 1;
  const bounds = [sensor.min, sensor.max, sensor.dangerLow, sensor.dangerHigh, sensor.warnLow, sensor.warnHigh]
    .filter((v) => Number.isFinite(v));
  const widest = bounds.length
    ? Math.max(...bounds.map((v) => Number(v).toFixed(decimals).length))
    : decimals + 4;
  return Math.max(4, widest);
}

/** Normalize a value into 0..1 across a sensor's configured range. */
export function normalize(v, min, max) {
  if (!Number.isFinite(v) || max === min) return 0;
  return Math.min(1, Math.max(0, (v - min) / (max - min)));
}

export function debounce(fn, ms = 200) {
  let t;
  return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms); };
}
