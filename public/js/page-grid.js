/* page-grid.js — Overview: the OP rail, every valve and sensor as a table, and
 * the station's controls (ABORT, sequences, bang-bang, timers, log,
 * notifications, status, PANDA tap) laid out on the page instead of in the
 * sidebar. Page id stays 'grid' and the
 * file stays index.html, so links and saved prefs keep working. */
import { bus } from './bus.js';
import {
  bootPage, armSection, controllerSection, sequenceSection, logSection, wireSidebar, openLog,
  linkState, fmtHz, fmtAge, deviceAgeMs, syncTitle, scanTitle, rateTitle,
} from './chrome.js';
import {
  $, el, clear, icon, fmtValue, fmtRate, fmtCurrent, fmtBytes, fmtCount, fmtDuration,
  coilState, shiftGate, confirmAction, valueWidthCh, toastsInto,
} from './util.js';
import { timerSection } from './timers.js';
import { attachValveTip } from './valve-tip.js';
import { opLogName, opState, nextOpName, currentAfterDelete, splitGroups } from './overview-model.js';
import { colorCss } from './data-layout.js';

const content = await bootPage('grid', { sidebar: false });
content.classList.add('overview');

/** Same window the Data page fits its rates over — one number, one meaning. */
const RATE_SECONDS = 3;
/** Tap lines kept on screen. */
const TAP_LINES = 500;

let configuring = false;
/** What the OP rail was last drawn from. */
let opSig = '';
const STATUS_TEXT = { ok: 'GOOD', warn: 'WARN', danger: 'DANGER', stale: 'STALE' };

/**
 * NOTHING ON THIS PAGE SCROLLS. It is laid out for a 1920 x 1032 content
 * area (a 1080p screen under the header) and zoomed as one, like the
 * sidebar, to whatever the window actually is -- see fitPage(). Only the logs
 * and the timer list scroll, inside themselves.
 */
const DESIGN_W = 1920;
const DESIGN_H = 1032;
const fit = el('div.ov-fit');
content.append(fit);

fit.append(
  el('nav.op-rail', { 'aria-label': 'Operations' },
    el('div.op-head', {},
      el('span.eyebrow', { text: 'OPs' }),
      el('button.icon-btn.op-gear#op-gear', {
        title: 'Configure the OP list: add, delete, rename',
        'aria-label': 'Configure OPs',
        'aria-pressed': 'false',
        html: icon('gear', 14),
        onclick: () => {
          configuring = !configuring;
          $('#op-gear').setAttribute('aria-pressed', String(configuring));
          renderOps(true);
        },
      })
    ),
    el('ol.op-list#op-list'),
    el('div.op-tools#op-tools')
  ),
  el('div.ov-col.ov-tables', {}, valveSection(), sensorSection()),
  // Timers first, so the leak-check presets sit in one place however many
  // timers run; the event log takes what is left and shrinks to make room.
  el('div.ov-col.ov-logs', {}, timerSection(), logSection(), noteSection(), tapSection()),
  // Every bang-bang card open, always: no fold, no column strip.
  el('div.ov-col.ov-bb', {}, controllerSection({ fold: false })),
  // ABORT tops the right-most column, above the sequences. Nothing on the
  // page scrolls (see fitPage), so it is always on screen.
  el('div.ov-col.ov-seq', {}, armSection(), sequenceSection(), statusSection())
);
// The sidebar's own state wiring, driving the sections mounted above.
wireSidebar();

bus.on('state', () => { renderOps(); updateValves(); updateSensors(); updateTap(); });
bus.on('tap', appendTap);
setInterval(updateStatus, 250);   // ages keep counting between frames
renderOps(true);
updateValves();
updateSensors();
updateTap();
updateStatus();
fitPage();
window.addEventListener('resize', fitPage);
// Content can grow under a fixed window (a sequence's progress block, a
// fault line), so the fit is re-checked every second as well.
setInterval(fitPage, 1000);

/**
 * Zoom the page so the design size fits the window, then further if any
 * column's content still overflows it. Measured and applied in one task, so
 * nothing paints in between; the zoom only changes when the content does.
 */
function fitPage() {
  const W = content.clientWidth, H = content.clientHeight;
  if (!W || !H) return;
  let z = Math.min(1, W / DESIGN_W, H / DESIGN_H);
  const apply = () => {
    fit.style.zoom = String(z);
    fit.style.width = `${W / z}px`;
    fit.style.height = `${H / z}px`;
  };
  apply();
  for (let i = 0; i < 3; i++) {
    let worst = 1;
    for (const col of fit.querySelectorAll(':scope > .ov-col, :scope > .op-rail')) {
      worst = Math.max(worst, col.scrollHeight / Math.max(1, col.clientHeight), col.scrollWidth / Math.max(1, col.clientWidth));
    }
    if (worst <= 1.002) break;
    z = z / worst;
    apply();
  }
}

// ---------------------------------------------------------------- OP rail --

function renderOps(force = false) {
  const ops = bus.state?.ops;
  if (!ops) return;
  // Never rebuilt under a name being typed: the next frame would eat it.
  if (!force && document.activeElement?.matches?.('#op-list input')) return;
  const sig = JSON.stringify([ops.list, ops.current, configuring]);
  if (!force && sig === opSig) return;
  opSig = sig;

  const host = $('#op-list');
  clear(host);
  ops.list.forEach((name, i) => {
    const state = opState(i, ops.current);
    const words = { complete: 'complete', active: 'in progress', pending: 'not started' }[state];
    host.append(el('li.op', { dataset: { state } },
      el('button.op-dot', {
        'aria-label': `${name}: ${words}${configuring ? '' : ' — click to make it the OP in progress'}`,
        'aria-current': state === 'active' ? 'step' : null,
        title: `${name}: ${words}`,
        disabled: configuring,
        onclick: () => pickOp(i),
      }),
      configuring
        ? el('input.op-input', {
            type: 'text', value: name, maxlength: '24', 'aria-label': `Rename ${name}`,
            onchange: (e) => renameOp(i, e.target.value),
          })
        : el('button.op-name', { text: name, title: `${name}: ${words}`, onclick: () => pickOp(i) }),
      configuring
        ? el('button.icon-btn.op-del', { title: `Delete ${name}`, 'aria-label': `Delete ${name}`, html: icon('minus', 12), onclick: () => deleteOp(i) })
        : null
    ));
  });

  const tools = $('#op-tools');
  clear(tools);
  if (configuring) {
    tools.append(
      el('button.btn.sm.wide', { html: `${icon('plus', 12)}<span>${nextOpName(ops.list)}</span>`, title: 'Add an OP at the end', onclick: addOp }),
      el('button.btn.sm.wide.ghost', { text: 'Reset progress', title: 'No OP in progress: every OP reads not started', onclick: () => bus.setCurrentOp(-1), disabled: ops.current < 0 })
    );
  }
}

/** Make OP `i` the one in progress, offering a fresh log file named after it. */
async function pickOp(i) {
  const { list, current } = bus.state.ops;
  if (configuring || i === current) return;
  const name = list[i];
  const log = opLogName(name);
  const rec = bus.state.recording;
  const choice = await confirmAction({
    title: `${name} in progress`,
    message: [
      i < current ? `Moving back from ${list[current]}.` : null,
      `Start a new log file "${log}"?`,
      rec?.active ? `The file now open (${rec.file}) will be closed first.` : null,
    ].filter(Boolean).join(' '),
    confirmLabel: 'START LOG',
    altLabel: 'SKIP LOG',
  });
  if (!choice) return;
  // Log first, so the new file carries the "OPnn in progress" line.
  if (choice === true) await openLog(log);
  await bus.setCurrentOp(i);
}

function renameOp(i, value) {
  const { list, current } = bus.state.ops;
  const name = value.trim();
  if (!name || name === list[i]) { renderOps(true); return; }
  bus.setOps(list.map((n, j) => (j === i ? name : n)), current);
}

function deleteOp(i) {
  const { list, current } = bus.state.ops;
  bus.setOps(list.filter((_, j) => j !== i), currentAfterDelete(current, i));
}

function addOp() {
  const { list, current } = bus.state.ops;
  bus.setOps([...list, nextOpName(list)], current);
}

// ----------------------------------------------------------- valve table --

function valveSection() {
  const groups = [...bus.config.valveGroups];
  // Any valve pointing at an undefined group still gets a row.
  for (const v of bus.config.valves) {
    if (!groups.some((g) => g.id === v.group)) groups.push({ id: v.group, label: v.group || 'Ungrouped' });
  }

  const tbody = el('tbody');
  for (const group of groups) {
    const valves = bus.config.valves.filter((v) => v.group === group.id);
    if (!valves.length) continue;
    tbody.append(el('tr.ov-group', {}, el('th', { colspan: '6' }, group.label, el('span.group-count', { text: ` · ${valves.length}` }))));
    for (const valve of valves) tbody.append(valveRow(valve));
  }

  return el('section.ov-section', {},
    el('div.section-title', {}, el('span', {}, 'Valves', el('span.group-count', { text: ` · ${bus.config.valves.length}` }))),
    el('table.data-table.fixed.ov-table', {},
      el('colgroup', {}, ['52px', 'auto', '112px', '84px', '84px', '116px'].map((w) => el('col', { style: w === 'auto' ? {} : { width: w } }))),
      el('thead', {}, el('tr', {},
        el('th', { text: 'Ch' }), el('th', { text: 'Name' }), el('th', { text: 'Tag' }),
        el('th', { text: 'Energized' }), el('th.num', { text: 'Current' }), el('th', { text: 'State' }))),
      tbody)
  );
}

function valveRow(valve) {
  const hazard = valve.type === 'igniter' || valve.momentary;
  const btn = el('button.ov-valve', {
    id: `vb-${valve.id}`,
    dataset: { state: 'closed', hazard: String(hazard), bb: 'false' },
    'aria-label': `${valve.id} — ${valve.name}`,
    onclick: (e) => onValveClick(valve, e),
  },
    el('span', { id: `vs-${valve.id}`, text: '––' }),
    el('span.v-lock.hidden', { id: `vl-${valve.id}`, html: icon('lock', 11) })
  );
  // The hover card, not a `title`: it keeps counting how long the valve has
  // been where it is, where a native tooltip freezes the moment it opens.
  attachValveTip(btn, valve, { detail: valveTipDetail });
  return el('tr', {},
    // The valve's own colour (config `color`, set on the Config page), then
    // its channel. Neutral when unset: a colour here is a choice, not a default.
    el('td.ov-ch', {},
      el('span.v-color', { style: { background: colorCss(valve.color, 'var(--idle)') } }),
      el('span', { text: String(valve.channel ?? '—') })),
    el('td', { text: valve.name, title: `${valve.name} · ${valve.type || ''}` }),
    el('td.ov-tag', { text: valve.id }),
    el('td', { id: `ve-${valve.id}` }),
    el('td.num', { id: `vd-${valve.id}`, text: '—' }),
    el('td.ov-state', {}, btn)
  );
}

/** The lines under the hover card's headline: wiring, and what a click would do. */
function valveTipDetail(valve) {
  const lines = [`channel ${valve.channel} · ${valve.normallyOpen ? 'normally open' : 'normally closed'} · safe ${valve.safeState}`];
  if (bus.valveOwner(valve.id)) return lines;
  const next = bus.valveState(valve.id) === 'open' ? 'closed' : 'open';
  const gate = bus.canCommand(valve.id, next);
  if (!gate.ok) lines.push(`🔒 ${gate.reason}`);
  else if (next !== valve.safeState) lines.push(`Hold SHIFT and click to ${next === 'open' ? 'OPEN' : 'CLOSE'}.`);
  return lines;
}

/**
 * Valve commands fire immediately — no confirmation dialog, deliberately:
 * ARM is the gate that makes actuators live, and the interlocks in bus and on
 * the server are what keep an unsafe command from landing. A command AWAY
 * from the safe state costs a held SHIFT, a guard against the mis-click.
 * Driving a valve toward its safe state never needs it.
 */
function onValveClick(valve, event) {
  const next = bus.valveState(valve.id) === 'open' ? 'closed' : 'open';
  const gate = bus.canCommand(valve.id, next);
  if (!gate.ok) return;
  if (next !== valve.safeState && !shiftGate(event, `${next === 'open' ? 'open' : 'close'} ${valve.name}`)) return;
  bus.commandValve(valve.id, next);
}

function updateValves() {
  if (!bus.state) return;
  for (const valve of bus.config.valves) {
    const btn = $(`#vb-${valve.id}`);
    if (!btn) continue;
    const state = bus.valveState(valve.id);
    // Under a live bang-bang loop the board is pulsing the coil, and the last
    // commanded state is not its position — so neither is shown.
    const owner = bus.valveOwner(valve.id);
    btn.dataset.state = state;
    btn.dataset.bb = String(Boolean(owner));
    btn.dataset.bbSide = String(!owner && Boolean(bus.valveSide(valve.id)));
    $(`#vs-${valve.id}`).textContent = owner ? 'BANG-BANG' : state === 'open' ? valve.openLabel : valve.closedLabel;

    const next = state === 'open' ? 'closed' : 'open';
    const gate = bus.canCommand(valve.id, next);
    btn.disabled = !gate.ok;
    // Whether the NEXT click needs SHIFT: it flips with the valve.
    btn.dataset.needsShift = String(gate.ok && next !== valve.safeState);
    // No padlock on a bang-bang valve: BANG-BANG already says why.
    $(`#vl-${valve.id}`).classList.toggle('hidden', gate.ok || Boolean(owner));

    // Energized: measured where the board senses current, else what the
    // command implies (a normally-open valve is energized to CLOSE).
    const dc = bus.state.valves?.[valve.id]?.dc;
    const en = $(`#ve-${valve.id}`);
    const coil = coilState(valve, state, dc);
    let text, kind = '', title;
    if (owner) {
      [text, kind, title] = ['PULSED', 'st-stale', 'The board is pulsing this coil under bang-bang.'];
    } else if (coil === 'unknown') {
      const on = valve.normallyOpen ? state === 'closed' : state === 'open';
      [text, kind, title] = [on ? 'YES' : 'NO', 'st-stale', 'From the commanded state; this channel does not measure current.'];
    } else if (coil === 'fault') {
      [text, kind, title] = ['FAULT', 'st-warn', dc.fault || `measured ${dc.energized ? 'energized' : 'de-energized'}, commanded ${state}`];
    } else {
      [text, title] = [coil === 'on' ? 'YES' : 'NO', `measured on ${dc.id}`];
    }
    en.textContent = text;
    en.className = kind;
    en.title = title;
    const amps = $(`#vd-${valve.id}`);
    amps.textContent = dc ? fmtCurrent(dc.amps) : '—';
    amps.title = dc?.id ? `current on ${dc.id}` : 'not measured';
  }
}

// ---------------------------------------------------------- sensor table --

function sensorSection() {
  const groups = bus.sensorGroups();
  const count = groups.reduce((n, g) => n + g.sensors.length, 0);
  // Two tables side by side, split at a group boundary: 29 rows in one would
  // not fit the screen's height, and nothing here scrolls.
  return el('section.ov-section', {},
    el('div.section-title', {}, el('span', {}, 'Sensors', el('span.group-count', { text: ` · ${count}` }))),
    el('div.ov-split', {}, splitGroups(groups).filter((half) => half.length).map(sensorTable))
  );
}

function sensorTable(groups) {
  const tbody = el('tbody');
  for (const group of groups) {
    tbody.append(el('tr.ov-group', {}, el('th', { colspan: '5' }, group.label, el('span.group-count', { text: ` · ${group.sensors.length}` }))));
    for (const s of group.sensors) {
      tbody.append(el('tr', { id: `sr-${s.id}` },
        el('td', { text: s.name, title: `${s.id} — ${s.name} · ${group.label}` }),
        el('td.ov-tag', { text: s.id }),
        el('td.num', {},
          el('span.ov-val', { id: `sv-${s.id}`, style: { minWidth: `${valueWidthCh(s)}ch` }, text: '––––' }),
          el('span.ov-units', { text: s.units || '' })),
        el('td.num.ov-rate', { id: `sx-${s.id}` }),
        el('td', { id: `ss-${s.id}` })
      ));
    }
  }
  return el('table.data-table.fixed.ov-table', {},
    el('colgroup', {}, ['auto', '44px', '92px', '82px', '58px'].map((w) => el('col', { style: w === 'auto' ? {} : { width: w } }))),
    el('thead', {}, el('tr', {},
      el('th', { text: 'Name' }), el('th', { text: 'Tag' }), el('th.num', { text: 'Value' }),
      el('th.num', { text: 'Rate' }), el('th', { text: 'Status' }))),
    tbody);
}

function updateSensors() {
  for (const group of bus.sensorGroups()) {
    for (const s of group.sensors) {
      const v = $(`#sv-${s.id}`);
      if (!v) continue;
      const status = bus.sensorStatus(s.id);
      v.textContent = fmtValue(bus.reading(s.id), s.decimals);
      v.parentElement.className = `num st-${status}`;   // value and units in the state colour
      const rate = fmtRate(bus.rate(s.id, RATE_SECONDS), s, { compact: true });
      const r = $(`#sx-${s.id}`);
      r.textContent = rate.text;
      r.dataset.dir = rate.dir;
      const st = $(`#ss-${s.id}`);
      st.textContent = STATUS_TEXT[status] || status.toUpperCase();
      st.className = `ov-status st-${status}`;
    }
  }
}

// ---------------------------------------------------------- system status --

function statusSection() {
  return el('section.sidebar-section.ov-sys', {},
    el('div.section-title', { text: 'System' }),
    el('table.ov-kv', {}, el('tbody#sys-rows')));
}

function updateStatus() {
  const s = bus.state;
  const host = $('#sys-rows');
  if (!s || !host) return;
  const rows = [];
  const row = (label, value, kind = '', title = '') => rows.push(el('tr', { title: title || null },
    el('th', { class: label.startsWith(' · ') ? 'sub' : null, text: label.replace(/^ · /, '') }),
    el('td', { class: kind || null, text: value })));

  row('Driver', (s.driver.name || 'driver').toUpperCase(), '', s.driver.detail || '');
  row('Server', bus.connected ? 'CONNECTED' : 'LINK LOST', bus.connected ? 'st-ok' : 'st-danger');
  for (const dev of s.driver.devices || []) {
    const name = (dev.key || dev.name || 'link').toUpperCase();
    const link = linkState(dev, s);
    const rate = dev.connected && Number.isFinite(dev.rxUpdateHz) ? dev.rxUpdateHz : null;
    const scan = dev.connected && dev.scan && Number.isFinite(dev.scan.hz) ? dev.scan : null;
    row(name, link.counting !== null ? `${link.text} ${fmtAge(link.counting)}` : link.text, `st-${link.kind}`,
      [dev.detail || name, dev.required ? 'required device' : 'optional device', ...syncTitle(dev), ...scanTitle(scan), ...rateTitle(dev, rate)].join('\n'));
    const age = deviceAgeMs(dev, s);
    if (age !== null) row(' · data age', fmtAge(age));
    if (rate !== null) row(' · update rate', fmtHz(rate));
    if (Number.isFinite(dev.sampleClockHz)) row(' · sample clock', fmtHz(dev.sampleClockHz));
    if (scan) row(' · scan', `${fmtHz(scan.hz)}${Number.isFinite(scan.jitterMs) ? ` ±${scan.jitterMs.toFixed(1)} ms` : ''}`);
    if (dev.connected && dev.sync) row(' · config', dev.sync === 'differs' ? 'DIFFERS' : 'IN SYNC', dev.sync === 'differs' ? 'st-warn' : '');
  }
  const rec = s.recording;
  if (rec) {
    row('Recording', rec.active ? rec.file : 'NOT LOGGING', rec.active ? 'st-ok' : 'st-stale');
    if (rec.active) row(' · lines', `${fmtCount(rec.rows)} · ${fmtBytes(rec.bytes)} · ${fmtDuration(rec.elapsed)}`, '', `${rec.rateHz} Hz`);
  }
  if (s.alerts) row('PT alerts', s.alerts.muted ? 'MUTED' : 'ON', s.alerts.muted ? 'st-warn' : '');
  row('Simulator', s.sim ? 'ON' : 'OFF', '', s.sim ? 'Hand valves and regulators are simulated (P&ID)' : '');
  host.replaceChildren(...rows);
}

// --------------------------------------------------------- notifications --

/** Toasts land here on the Overview instead of floating over the page (util.js toastsInto). */
function noteSection() {
  const list = el('div.log-list.note-list');
  toastsInto(list);
  return el('section.sidebar-section.ov-notes', {},
    el('div.section-title', {}, 'Notifications',
      el('button.btn.sm.ghost', { text: 'CLEAR', onclick: () => clear(list) })),
    list);
}

// ------------------------------------------------------------- PANDA tap --

function tapSection() {
  return el('section.sidebar-section.ov-tap', {},
    el('div.section-title', {}, 'PANDA tap',
      el('label.toggle', { title: 'Stream the raw PANDA serial traffic to the operator stations' },
        el('input#tap-toggle', { type: 'checkbox', onchange: (e) => bus.setTap(e.target.checked) }),
        el('span.track'),
        el('span', { text: 'Stream' }))),
    el('div.empty-note.hidden#tap-note'),
    el('div.tap-list#tap-list'));
}

function updateTap() {
  const tap = bus.state?.tap;
  if (!tap) return;
  const toggle = $('#tap-toggle');
  toggle.checked = tap.enabled;
  toggle.disabled = !tap.available;
  const note = $('#tap-note');
  const list = $('#tap-list');
  const text = !tap.available
    ? `No PANDA serial link on this driver (${bus.state.driver.name || 'unknown'}).`
    : !tap.enabled && !list.childElementCount ? 'Off. Turn on Stream to watch every line to and from the board.' : '';
  note.textContent = text;
  note.classList.toggle('hidden', !text);
  list.classList.toggle('hidden', !tap.available);
}

function appendTap({ lines = [], dropped = 0 }) {
  const list = $('#tap-list');
  const atBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 40;
  if (dropped) list.append(el('div.tap-line.tap-drop', { text: `… ${dropped} lines dropped` }));
  for (const l of lines) {
    list.append(el('div.tap-line', { dataset: { dir: l.dir } },
      el('span.lt', { text: new Date(l.t).toTimeString().slice(0, 8) }),
      el('span.td', { text: l.dir === 'tx' ? 'TX' : 'RX' }),
      el('span.lm', { text: l.text })));
  }
  while (list.childElementCount > TAP_LINES) list.firstChild.remove();
  if (atBottom) list.scrollTop = list.scrollHeight;
  updateTap();
}
