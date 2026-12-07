/* alerts.js — PT and valve alerts, counted on a card in the header.
 *
 * The ALERTS card sits immediately left of STATE: a triangle counting MINOR
 * alerts and a diamond counting MAJOR ones (shapes as well as colours, so it
 * reads without colour). Hovering, focusing or tapping either opens a popover
 * under the header listing that level's alerts, with MUTE ALL and SHOW ALL in
 * its footer. Two kinds of alert are counted:
 *
 *   PT       a pressure sensor outside its own thresholds, the same fields that
 *            already colour its tile and card: warnLow/warnHigh raise a MINOR
 *            alert (yellow), dangerLow/dangerHigh a MAJOR one (flashing red).
 *            The boards' own transducers are watched too.
 *
 *   VALVE    a custom rule in `alerts.valves`: "raise a MAJOR alert when
 *            LOX-VENT has been OPEN for more than 120 s". A rule may watch a
 *            valve open, closed, or under bang-bang. Several rules on the same
 *            valve and state (a minor at 60 s, a major at 300 s) are one alert
 *            that escalates, not two rows.
 *
 * Both are edited on the Config page's Alerts tab and applied live, without
 * reloading this screen.
 *
 * What the card is NOT is an interlock. Nothing here moves a valve or trips an
 * abort — the stand's trips live on the server (abortAbove, sequence abort
 * conditions). This is the thing that makes sure a human has noticed.
 *
 * MUTE is stand-wide and lives on the server, so muting from the P&ID still
 * holds after switching to the Control Grid, and on every other station. A
 * muted card says MUTED and still counts what is active: muting silences the
 * alarm (tone and flash), it does not blind the operator. Each alert can also
 * be dismissed on its own on this station: it still counts, its row dims, and
 * it comes back if it escalates.
 */
import { bus } from './bus.js';
import { $, el, clear, fmtValue, fmtElapsed } from './util.js';
import { cssRect, tabZoom } from './tab-zoom.js';

/**
 * How long a channel has to read in bounds before its alert is dropped. A PT
 * sitting on a threshold jitters across it several times a second, and a list
 * that blinks rows in and out at that rate is unreadable exactly when it
 * matters. Valve alerts clear at once: a valve does not jitter.
 */
const CLEAR_HOLD_MS = 1500;

const RANK = { minor: 1, major: 2 };

/** What a valve rule's `state` means, as a row prints it. */
export const VALVE_ALERT_STATES = { open: 'OPEN', closed: 'CLOSED', bb: 'BANG-BANG' };

/**
 * key -> { key, kind, level, since, okSince, dismissed, ... }
 *   PT:    key `pt:<sensor id>`, plus { sensor, bound, stale }
 *   valve: key `valve:<valve id>:<state>`, plus { valve, state, rule, heldMs }
 */
const active = new Map();
let card = null;
/** The P&ID sidebar's WARNINGS terminal, if this page has one: { node, counts, note, body, list }. */
let section = null;

/** Builds the ALERTS card into the header, immediately left of STATE. */
export function mountAlerts() {
  card = buildCard();
  $('#hs-state').before(card);
  window.addEventListener('resize', () => { if (pop) placePop(); });

  bus.on('state', evaluate);
  // Durations keep counting between frames, and after they stop arriving —
  // and a valve rule has to come due on time even if no frame lands on it.
  setInterval(evaluate, 500);
  armAudio();
  evaluate();
}

// ------------------------------------------------------------- evaluation --

/** Every transducer an alert can be raised on: PTs with at least one bound. */
function watched() {
  const hasBound = (s) => [s.warnLow, s.warnHigh, s.dangerLow, s.dangerHigh].some((v) => Number.isFinite(v));
  return [
    ...bus.config.sensors.filter((s) => s.kind === 'pressure'),
    ...bus.boardSensors().filter((s) => (s.kind ?? 'pressure') === 'pressure'),
  ].filter(hasBound);
}

function evaluate() {
  if (!bus.state || !card) return;
  if (bus.config.alerts?.enabled === false) {
    active.clear();
    render();
    return;
  }

  const now = Date.now();
  const seen = new Set();
  evaluateSensors(now, seen);
  evaluateValves(now, seen);

  // A sensor whose bounds were removed, a rule that was deleted, or anything
  // that left the config, takes its alert with it.
  for (const key of active.keys()) if (!seen.has(key)) active.delete(key);

  // Honoured only while this page is just loaded; after that a new alert is
  // a new alert.
  if (carried.size && now - loadedAt > CARRY_MAX_AGE_MS) carried.clear();
  persist(now);
  render();
}

/** Raise, escalate or refresh an alert. `since` defaults to now. */
function raise(key, level, fields, since) {
  const a = active.get(key);
  if (!a) {
    // Carried over from the page this station was on a moment ago, so
    // switching from the Grid to the P&ID does not restart "for 3m 10s" or
    // bring back what the operator already dismissed.
    const prior = carried.get(key);
    active.set(key, {
      key, level, okSince: null, ...fields,
      since: since ?? prior?.since ?? Date.now(),
      dismissed: prior && RANK[prior.dismissed] >= RANK[level] ? prior.dismissed : null,
    });
    return;
  }
  Object.assign(a, fields);
  a.okSince = null;
  if (level !== a.level) {
    a.level = level;
    // Escalation brings a dismissed alert back; easing off does not.
    if (a.dismissed && RANK[level] > RANK[a.dismissed]) a.dismissed = null;
  }
}

function evaluateSensors(now, seen) {
  for (const sensor of watched()) {
    const key = `pt:${sensor.id}`;
    seen.add(key);
    const status = bus.sensorStatus(sensor.id);
    const level = status === 'danger' ? 'major' : status === 'warn' ? 'minor' : null;
    const a = active.get(key);

    if (level) {
      raise(key, level, { kind: 'pt', sensor, bound: crossed(sensor, bus.reading(sensor.id)), stale: false });
    } else if (a) {
      // A stale channel is not back in bounds — it is not saying anything.
      // The link alert under the header covers that; the row stays as it was.
      if (status === 'stale') { a.stale = true; continue; }
      a.stale = false;
      a.okSince ??= now;
      if (now - a.okSince >= CLEAR_HOLD_MS) active.delete(key);
    }
  }
}

/**
 * The valve rules. Each (valve, state) pair is one alert: of the rules on it
 * whose time is up, the most severe wins.
 *
 * "How long" is measured on the server's clock from when the valve entered
 * the state (`at`, or `bbSince` for bang-bang), so a rule comes due at the
 * same moment on every station, and an alert raised before a page load
 * resumes with the right age after it.
 */
function evaluateValves(now, seen) {
  const groups = new Map();
  for (const rule of bus.config.alerts?.valves || []) {
    if (rule?.enabled === false || !bus.valve(rule.valve) || !VALVE_ALERT_STATES[rule.state]) continue;
    const key = `valve:${rule.valve}:${rule.state}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(rule);
  }

  for (const [key, rules] of groups) {
    seen.add(key);
    const { valve: valveId, state } = rules[0];
    const held = heldFor(valveId, state);
    const limit = (r) => Math.max(0, Number(r.afterSeconds) || 0) * 1000;

    const due = held === null ? [] : rules.filter((r) => held >= limit(r));
    if (!due.length) { active.delete(key); continue; }

    const rank = (r) => RANK[r.level] || RANK.minor;
    const rule = due.reduce((best, r) => (rank(r) > rank(best)
      || (rank(r) === rank(best) && limit(r) > limit(best)) ? r : best));
    // Aged from the moment the FIRST rule on this pair came due, not from
    // this frame, so the row reads right after a reload.
    const firstDue = Math.min(...due.map(limit));
    // The winning rule's message, or — if it has none — the latest one that
    // does, so escalating to a bare major rule does not drop the instruction
    // the minor one carried.
    const message = rule.message
      || [...due].sort((a, b) => limit(b) - limit(a)).find((r) => r.message)?.message
      || '';
    raise(key, RANK[rule.level] ? rule.level : 'minor',
      { kind: 'valve', valve: bus.valve(valveId), state, rule, message, heldMs: held },
      now - (held - firstDue));
  }
}

/** How long a valve has been in `state`, in ms, or null if it is not in it. */
function heldFor(valveId, state) {
  const v = bus.state?.valves?.[valveId];
  if (!v) return null;
  const owned = Boolean(bus.valveOwner(valveId));
  if (state === 'bb') return owned ? bus.sinceServer(v.bbSince) : null;
  // A valve under bang-bang is in neither position as far as GC knows.
  if (owned || v.state !== state) return null;
  return bus.sinceServer(v.at);
}

// --------------------------------------------------- across page loads --

/**
 * Every page here is its own load, so the card's memory would otherwise end
 * at each navigation. Kept in sessionStorage: this tab, this session, and
 * only honoured if written in the last few seconds — an alert remembered from
 * an hour ago is not the alert that is active now.
 */
const CARRY_KEY = 'gc4-alerts';
const CARRY_MAX_AGE_MS = 5000;
const loadedAt = Date.now();
const carried = (() => {
  try {
    const saved = JSON.parse(sessionStorage.getItem(CARRY_KEY) || 'null');
    if (!saved || Date.now() - saved.at > CARRY_MAX_AGE_MS) return new Map();
    return new Map(Object.entries(saved.alerts || {}));
  } catch { return new Map(); }
})();

let persistedAt = 0;
function persist(now) {
  if (now - persistedAt < 500) return;
  persistedAt = now;
  const alerts = {};
  for (const [key, a] of active) alerts[key] = { since: a.since, dismissed: a.dismissed };
  try { sessionStorage.setItem(CARRY_KEY, JSON.stringify({ at: now, alerts })); } catch { /* ignore */ }
}

/** Which bound is crossed, for the row: { dir: 'HIGH'|'LOW', limit }. */
function crossed(s, v) {
  if (!Number.isFinite(v)) return null;
  if (Number.isFinite(s.dangerHigh) && v >= s.dangerHigh) return { dir: 'HIGH', limit: s.dangerHigh };
  if (Number.isFinite(s.dangerLow) && v <= s.dangerLow) return { dir: 'LOW', limit: s.dangerLow };
  if (Number.isFinite(s.warnHigh) && v >= s.warnHigh) return { dir: 'HIGH', limit: s.warnHigh };
  if (Number.isFinite(s.warnLow) && v <= s.warnLow) return { dir: 'LOW', limit: s.warnLow };
  return null;
}

// ---------------------------------------------------------------- render --

/** Inline SVG shapes, 24-unit box. Minor and major differ in shape, not only colour. */
const SHAPES = {
  minor: '<path d="M12 2.5 23 21H1z"/>',
  // A diamond, not an octagon: at 13px an octagon reads as a circle.
  major: '<path d="M12 1 23 12 12 23 1 12z"/>',
};
const MUTED_GLYPH = '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2.2"'
  + ' stroke-linecap="round" stroke-linejoin="round"><path d="M3 9h4l5-4.5v15L7 15H3z" fill="currentColor"/>'
  + '<path d="M16 9.5l5 5M21 9.5l-5 5"/></svg>';
const LEVEL_NAME = { minor: 'MINOR', major: 'MAJOR' };

const isShown = (a) => !a.dismissed || RANK[a.level] > RANK[a.dismissed];

function buildCard() {
  return el('div.hs-alerts#hs-alerts', { dataset: { muted: 'false', off: 'false' } },
    el('span.hs-label', {},
      el('span', { text: 'Alerts' }),
      el('span.hs-alerts-note#hs-alerts-note')
    ),
    el('div.hs-alerts-inds', {}, indicator('minor'), indicator('major')),
    // Announces a change of the counts; the shapes themselves say nothing to a screen reader.
    el('span.visually-hidden#hs-alerts-live', { 'aria-live': 'assertive' })
  );
}

function indicator(level) {
  const b = el(`button.alert-ind.${level}`, {
    type: 'button',
    dataset: { level, n: '0', flash: 'false' },
    'aria-haspopup': 'dialog',
    'aria-expanded': 'false',
    html: `<svg viewBox="0 0 24 24" aria-hidden="true">${SHAPES[level]}</svg><span class="slot alert-n">0</span>`,
  });
  // Hover is mouse only: a tap fires pointerenter too, then the click pins it.
  b.addEventListener('pointerenter', (e) => { if (e.pointerType === 'mouse') openPop(level); });
  b.addEventListener('pointerleave', (e) => { if (e.pointerType === 'mouse') closeSoon(); });
  b.addEventListener('focus', () => openPop(level));
  b.addEventListener('focusout', onFocusOut);
  b.addEventListener('click', () => {
    if (pop?.level === level && pop.pinned) closePop();
    else openPop(level, true);
  });
  // The popover hangs from <body>, after everything else in tab order: Tab
  // from an open indicator goes into it rather than past it.
  b.addEventListener('keydown', (e) => {
    if (e.key !== 'Tab' || e.shiftKey || pop?.level !== level) return;
    const first = pop.node.querySelector('button');
    if (first) { e.preventDefault(); first.focus(); }
  });
  return b;
}

function render() {
  if (!card) return;
  const muted = Boolean(bus.state?.alerts?.muted);
  const off = bus.config.alerts?.enabled === false;
  const all = [...active.values()].sort((a, b) => RANK[b.level] - RANK[a.level] || a.since - b.since);
  // The alarm: an un-muted major nobody here has dismissed. Tone and flash together.
  const flash = !muted && all.some((a) => a.level === 'major' && isShown(a));
  alarm(flash);

  card.dataset.muted = String(muted);
  card.dataset.off = String(off);
  const note = $('#hs-alerts-note');
  const noteSig = off ? 'off' : muted ? 'muted' : '';
  if (note.dataset.sig !== noteSig) {
    note.dataset.sig = noteSig;
    note.innerHTML = off ? '· OFF' : muted ? `${MUTED_GLYPH}<span>MUTED</span>` : '';
  }
  card.title = off ? 'Alerts are turned off (Config → Alerts)' : '';

  const counts = { minor: 0, major: 0 };
  for (const a of all) counts[a.level]++;
  for (const level of ['minor', 'major']) {
    const ind = card.querySelector(`.alert-ind.${level}`);
    const n = String(counts[level]);
    if (ind.dataset.n !== n) {
      ind.dataset.n = n;
      ind.lastChild.textContent = n;
      ind.setAttribute('aria-label', `${n} ${level} alert${n === '1' ? '' : 's'}`);
    }
    // Set only on change, so the flash is not restarted every frame.
    const f = String(level === 'major' && flash);
    if (ind.dataset.flash !== f) ind.dataset.flash = f;
  }
  const live = $('#hs-alerts-live');
  const said = `${counts.major} major, ${counts.minor} minor alerts${muted ? ', muted' : ''}`;
  if (live.textContent !== said) live.textContent = said;

  if (pop) renderPop(all, muted, off);
  if (section) renderSection(all, counts, muted, off);
}

// --------------------------------------------------------------- popover --

/**
 * The open list: { level, node, pinned }. Hung from <body> under the header,
 * because the header's segments clip what is inside them. Opened by hover
 * (closing after a short delay, so the pointer can cross into it), by focus,
 * or by a click/tap, which pins it until a second click or a press outside.
 * Escape does not close it: Escape is the stand's ABORT.
 */
let pop = null;
let closeTimer = null;
const CLOSE_DELAY_MS = 250;

function openPop(level, pin = false) {
  cancelClose();
  if (pop && pop.level !== level) closePop();
  if (!pop) {
    const node = el('div.alert-pop', { role: 'dialog', 'aria-label': `${LEVEL_NAME[level]} alerts`, dataset: { level } });
    node.addEventListener('pointerenter', cancelClose);
    node.addEventListener('pointerleave', (e) => { if (e.pointerType === 'mouse') closeSoon(); });
    node.addEventListener('focusout', onFocusOut);
    document.body.append(node);
    pop = { level, node, pinned: false };
    document.addEventListener('pointerdown', onOutside, true);
    card.querySelector(`.alert-ind.${level}`).setAttribute('aria-expanded', 'true');
    render();
  }
  pop.pinned ||= pin;
}

function closePop() {
  cancelClose();
  if (!pop) return;
  card.querySelector(`.alert-ind.${pop.level}`).setAttribute('aria-expanded', 'false');
  pop.node.remove();
  pop = null;
  document.removeEventListener('pointerdown', onOutside, true);
}

function closeSoon() {
  if (!pop || pop.pinned) return;
  cancelClose();
  closeTimer = setTimeout(closePop, CLOSE_DELAY_MS);
}

function cancelClose() {
  clearTimeout(closeTimer);
  closeTimer = null;
}

const inside = (n) => n instanceof Node && (card.contains(n) || pop?.node.contains(n));

function onOutside(e) {
  if (!inside(e.target)) closePop();
}

function onFocusOut(e) {
  // A rebuild of the list drops focus to <body> (relatedTarget null) — not a move away.
  if (!pop || pop.pinned || !e.relatedTarget || inside(e.relatedTarget)) return;
  closeSoon();
}

function placePop() {
  const r = cssRect(card.querySelector(`.alert-ind.${pop.level}`));
  const vw = document.documentElement.clientWidth / tabZoom();
  pop.node.style.top = `${cssRect($('.app-header')).bottom}px`;
  pop.node.style.left = `${Math.max(8, Math.min(r.left - 8, vw - pop.node.offsetWidth - 8))}px`;
}

function renderPop(all, muted, off) {
  const node = pop.node;
  const rows = all.filter((a) => a.level === pop.level);
  const anyDismissed = all.some((a) => !isShown(a));

  const sig = `${muted}|${off}|${anyDismissed}|${rows.map((a) => `${a.key}:${isShown(a)}`).join(',')}`;
  rebuild(node, sig, () => [
    el('div.alert-pop-head', {},
      el('span', { text: `${LEVEL_NAME[pop.level]} alerts` }),
      el('span.alert-pop-count', { text: String(rows.length) }),
      muted ? el('span.alert-pop-muted', { html: `${MUTED_GLYPH}<span>Muted</span>` }) : null
    ),
    rows.length
      ? el('div.alert-list', {}, rows.map(row))
      : el('div.alert-empty', { text: off ? 'Alerts are turned off (Config → Alerts).' : `No ${pop.level} alerts.` }),
    foot(muted, anyDismissed)
  ]);
  for (const a of rows) updateRow(a, node);
  placePop();
}

/**
 * Rebuilt only when the SET of rows changes (or what the footer offers), so
 * hover and focus survive telemetry frames; the text inside is updated in place.
 */
function rebuild(node, sig, build) {
  if (node.dataset.sig === sig) return;
  node.dataset.sig = sig;
  const focused = node.contains(document.activeElement) ? document.activeElement.dataset.focusKey : null;
  clear(node);
  node.append(...build().filter(Boolean));   // Node.append would print a null as "null"
  if (focused) node.querySelector(`[data-focus-key="${CSS.escape(focused)}"]`)?.focus();
}

// ------------------------------------------------------ warnings terminal --

/**
 * The P&ID sidebar's WARNINGS section, in place of the event log: every
 * active alert, majors first and then oldest first, in the popover's rows
 * with the card's triangle / diamond in front. Same footer, same actions.
 * chrome.js mounts it; render() keeps it live.
 */
export function warningsSection() {
  const counts = el('span.warn-counts', {}, warnCount('minor'), warnCount('major'));
  const note = el('span.warn-note');
  const list = el('div.log-list.warn-list');   // .log-list: sidebar-fit.js measures the section around it
  const body = el('div.warn-foot');
  const node = el('div.sidebar-section.grow.warn-section', {},
    el('div.section-title', {}, el('span', { text: 'Warnings' }), note, counts),
    el('div.log-panel', {}, list, body)
  );
  section = { node, counts, note, body, list };
  return node;
}

function warnCount(level) {
  return el(`span.warn-count.${level}`, {
    dataset: { n: '0' },
    html: `<svg viewBox="0 0 24 24" aria-hidden="true">${SHAPES[level]}</svg><span class="slot">0</span>`,
  });
}

function renderSection(all, counts, muted, off) {
  const { counts: countsNode, note, body, list } = section;
  for (const level of ['minor', 'major']) {
    const c = countsNode.querySelector(`.warn-count.${level}`);
    const n = String(counts[level]);
    if (c.dataset.n !== n) {
      c.dataset.n = n;
      c.lastChild.textContent = n;
      c.title = `${n} ${level} alert${n === '1' ? '' : 's'}`;
    }
  }
  const noteSig = off ? 'off' : muted ? 'muted' : '';
  if (note.dataset.sig !== noteSig) {
    note.dataset.sig = noteSig;
    note.innerHTML = off ? 'Off' : muted ? `${MUTED_GLYPH}<span>Muted</span>` : '';
  }

  const anyDismissed = all.some((a) => !isShown(a));
  rebuild(list, `${off}|${all.map((a) => `${a.key}:${a.level}:${isShown(a)}`).join(',')}`, () => (all.length
    ? all.map((a) => {
        const r = row(a);
        r.prepend(el('span.alert-shape', { html: `<svg viewBox="0 0 24 24" aria-hidden="true">${SHAPES[a.level]}</svg>` }));
        return r;
      })
    : [el('div.alert-empty', { text: off ? 'Alerts are turned off (Config → Alerts).' : 'No active warnings' })]));
  rebuild(body, `${muted}|${anyDismissed}`, () => [foot(muted, anyDismissed)]);
  for (const a of all) updateRow(a, list);
}

function foot(muted, anyDismissed) {
  const canMute = !bus.spectator;
  if (!canMute && !anyDismissed) return null;
  return el('div.alert-pop-foot', {},
    // Dismissed-but-active alerts get a way back without waiting for them to
    // escalate.
    anyDismissed
      ? el('button.btn.sm', {
          type: 'button',
          text: 'SHOW ALL',
          dataset: { focusKey: 'show-all' },
          title: 'Bring back the alerts you dismissed on this station',
          onclick: () => { for (const a of active.values()) a.dismissed = null; render(); },
        })
      : null,
    canMute
      ? el('button.btn.sm', {
          type: 'button',
          text: muted ? 'UNMUTE' : 'MUTE ALL',
          dataset: { focusKey: 'mute' },
          title: muted
            ? 'Bring the alert tone and flash back, on every station'
            : 'Silence the alert tone and flash on every station until unmuted.\n'
              + 'Active alerts are still counted on the ALERTS card.',
          onclick: () => bus.setAlertsMuted(!muted),
        })
      : null
  );
}

function row(a) {
  const tag = a.kind === 'valve'
    ? (a.valve.pid?.tag || a.valve.id).replace(/\n/g, ' ')
    : a.sensor.pid?.tag?.replace(/\n/g, ' ') || a.sensor.id;
  const id = a.kind === 'valve' ? a.valve.id : a.sensor.id;
  return el(`div.alert-row.${a.level}.${a.kind}`, { dataset: { key: a.key, dismissed: String(!isShown(a)) } },
    el('span.alert-tag', { text: tag, title: id }),
    el('span.alert-name'),
    el('span.alert-val'),
    el('span.alert-bound'),
    el('span.alert-age'),
    isShown(a)
      ? el('button.alert-x', {
          type: 'button',
          text: '✕',
          title: 'Dismiss this alert on this station. It still counts, and comes back if it gets worse.',
          'aria-label': `Dismiss ${id} alert`,
          dataset: { focusKey: `x:${a.key}` },
          onclick: () => { a.dismissed = a.level; render(); },
        })
      : el('span')
  );
}

function updateRow(a, root) {
  const node = root.querySelector(`.alert-row[data-key="${CSS.escape(a.key)}"]`);
  if (!node) return;
  const set = (sel, text) => {
    const n = node.querySelector(sel);
    if (n.textContent !== text) n.textContent = text;
  };

  if (a.kind === 'valve') {
    // "LOX Vent — vent before loading" · "OPEN 2m 10s" · "limit 2m 00s"
    set('.alert-name', a.message ? `${a.valve.name} — ${a.message}` : a.valve.name);
    set('.alert-val', `${VALVE_ALERT_STATES[a.state]} ${fmtElapsed(a.heldMs)}`);
    set('.alert-bound', `limit ${fmtElapsed((Number(a.rule.afterSeconds) || 0) * 1000)}`);
    set('.alert-age', `for ${fmtElapsed(Date.now() - a.since)}`);
    node.dataset.stale = 'false';
    return;
  }

  const s = a.sensor;
  node.dataset.stale = String(Boolean(a.stale));
  set('.alert-name', s.name || '');
  set('.alert-val', `${fmtValue(bus.reading(s.id), s.decimals ?? 1)} ${s.units || ''}`);
  set('.alert-bound', a.okSince
    ? 'back in bounds'
    : a.bound ? `${a.bound.dir} ${a.bound.dir === 'HIGH' ? '≥' : '≤'} ${a.bound.limit}` : '');
  set('.alert-age', `for ${fmtElapsed(Date.now() - a.since)}`);
}

// ----------------------------------------------------------------- sound --

/**
 * A two-tone chirp every 1.2 s while an un-muted MAJOR alert is showing.
 *
 * Browsers will not start audio before the page has been interacted with, so
 * the context is created on the first click or key. An operator station has
 * had one long before anything goes out of bounds; a station nobody has
 * touched stays silent, which is the browser's rule rather than ours.
 */
let audio = null;
let alarmTimer = null;

function armAudio() {
  const start = () => {
    if (audio) return;
    try { audio = new (window.AudioContext || window.webkitAudioContext)(); } catch { audio = null; }
  };
  window.addEventListener('pointerdown', start, { once: true, capture: true });
  window.addEventListener('keydown', start, { once: true, capture: true });
}

function alarm(on) {
  const wanted = on && !bus.spectator && bus.config.alerts?.sound !== false;
  if (wanted && !alarmTimer) {
    chirp();
    alarmTimer = setInterval(chirp, 1200);
  } else if (!wanted && alarmTimer) {
    clearInterval(alarmTimer);
    alarmTimer = null;
  }
}

function chirp() {
  if (!audio) return;
  if (audio.state === 'suspended') audio.resume().catch(() => {});
  const t0 = audio.currentTime;
  for (const [i, f] of [[0, 880], [1, 660]]) {
    const osc = audio.createOscillator();
    const gain = audio.createGain();
    osc.type = 'square';
    osc.frequency.value = f;
    const at = t0 + i * 0.16;
    gain.gain.setValueAtTime(0.0001, at);
    gain.gain.exponentialRampToValueAtTime(0.08, at + 0.01);
    gain.gain.exponentialRampToValueAtTime(0.0001, at + 0.14);
    osc.connect(gain).connect(audio.destination);
    osc.start(at);
    osc.stop(at + 0.15);
  }
}
