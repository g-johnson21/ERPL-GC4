/* copv-press-script.js — the COPV Press Tool when the press is a script.
 *
 * On the cRIO drivers the walk up a list of target pressures is the script
 * sequence `copv_press` (scripts/moe/example.py), not press-step.js: each step
 * is a `hold_point`, so this window's PROCEED is that hold point's Proceed, and
 * the controller runs the GN2 loop and judges "target reached" and "timed out"
 * itself, every scan, whether or not this page is open.
 *
 * What the window shows is what the controller says: the live GN2 bus reading,
 * the step and target the script publishes (its variables copv_step, copv_steps
 * and copv_target), the hold point's message, and what the sequence is waiting
 * for. It plans nothing of its own. The targets and the step timeout are script
 * parameters, edited on Config > Scripts within their limits.
 *
 * Start and Proceed move the stand away from safe, so they take SHIFT as a
 * sequence start does; Stop and Vent are the safe direction and do not. copv-press.js
 * owns the window element and its dragging and calls into this module when the
 * stand's pressStep snapshot says `script: true`.
 */
import { bus } from './bus.js';
import { el, clear, fmtValue, toast, shiftGate, confirmAction } from './util.js';
import { holdPoint, sequenceStatusLine } from './scripts-model.js';
import { bbField } from './gn2-card.js';

/** Whether this stand's COPV tool is a script (the cRIO drivers, with a copv_press sequence and a GN2 loop). */
export function isScriptTool() { return bus.state?.pressStep?.script === true; }

const ps = () => bus.state?.pressStep ?? null;
const valveName = (id) => bus.valve(id)?.name ?? id;
const ptTag = (s) => s?.pid?.tag?.replace(/\n/g, ' ') || s?.id || '—';

/** The sequence block when it is the COPV sequence that is running, else null. */
function mySequence() {
  const s = bus.state?.sequence;
  return s?.running && s.id === ps()?.sequence ? s : null;
}

/**
 * Where the tool stands and what Start would run into. `hard` is a block the
 * controller enforces whatever this page does, said before the click.
 */
export function assessScript() {
  const snap = ps();
  const seq = mySequence();
  const other = bus.state?.sequence?.running && !seq ? bus.state.sequence : null;
  const sensor = bus.sensor(snap?.sensor);
  const p = bus.reading(sensor?.id);
  const point = seq ? holdPoint(seq) : null;
  const hard = seq ? null
    : other ? `"${other.name}" is running`
      : bus.state?.abort?.active ? 'Stand is in ABORT'
        : !bus.state?.armed ? 'Requires ARM'
          : !bus.connected ? 'No link to the server'
            : null;
  return { snap, seq, other, sensor, p, d: sensor?.decimals ?? 0, point, hard };
}

/** Build the window's contents. Called when it opens or the mode changes. */
export function renderScriptWindow(win, { startDrag, onClose }) {
  clear(win);
  win.append(
    el('div.press-grip', { title: 'Drag to move · C to open', onpointerdown: startDrag },
      el('span.press-title', { text: 'COPV PRESS' }),
      el('span.press-step-count'),
      el('span.press-grip-fill'),
      el('button.timer-icon-btn', { text: '✕', title: 'Close the tool', 'aria-label': 'Close', onclick: onClose })),
    // The bang-bang card's layout, as in copv-press.js: the values are read-only here.
    el('div.press-body.bb-card', {},
      el('div.bb-readout', {},
        el('span.now.press-reading-value', { style: { minWidth: '6ch' } }),
        el('span.tgt', { text: 'psi' }),
        el('span.out.press-out', { text: 'OFF', dataset: { tone: 'idle' } })),
      el('div.bb-compare', {}, el('span.press-pt')),
      el('div.bb-grid.press-grid-two', {},
        bbField('Next target · psi', el('span.bb-ro.press-target-value'), { box: 'target', sub: true }),
        bbField('Sequence', el('span.bb-ro.press-seq-value'), { box: 'seq', sub: true })),
      el('div.bb-config-actions', {},
        el('span.bb-config-status.press-status', { role: 'status' }),
        el('button.btn.sm.bb-push.press-proceed', { text: 'Start', onclick: (e) => startOrProceed(e) })),
      el('div.bb-overrides', {},
        el('button.btn.sm.press-stop', { text: 'Stop', onclick: stopRun }),
        el('button.btn.sm.danger.press-vent', { text: 'Vent', onclick: (e) => vent(e) })),
      el('div.press-note', { text: 'Targets and the step timeout are script parameters: Config > Scripts.' })));
}

let busy = false;
export function setBusy(v) { busy = v; }

/** Everything that changes with telemetry, without rebuilding the window. */
export function tickScriptWindow(win, shiftHeld) {
  const a = assessScript();
  const { snap, seq, point, p, d, hard } = a;
  const q = (sel) => win.querySelector(sel);
  if (!snap || !q('.press-status')) return;

  q('.press-step-count').textContent = Number.isFinite(snap.steps) && snap.steps > 0
    ? (seq ? `STEP ${Math.min(snap.step || 0, snap.steps)}/${snap.steps}` : `${snap.steps} STEPS`)
    : '';
  q('.press-pt').textContent = ptTag(a.sensor);
  q('.press-reading-value').textContent = fmtValue(p, d);

  const target = seq && Number.isFinite(snap.target) && snap.target > 0 ? snap.target : null;
  q('.press-target-value').textContent = target !== null ? fmtValue(target, d) : '––';
  q('[data-box="target"] .bb-f-sub').textContent = target !== null && Number.isFinite(p)
    ? `${fmtValue(Math.max(0, target - p), d)} psi to go` : '';
  q('.press-seq-value').textContent = seq ? `T+${seq.t.toFixed(0)} s` : 'idle';
  q('[data-box="seq"] .bb-f-sub').textContent = seq?.line ? `line ${seq.line}` : '';

  const status = q('.press-status');
  const gn2 = bus.state?.gn2Press;
  const out = q('.press-out');
  [out.textContent, out.dataset.tone] = point ? ['HOLD', 'ok'] : seq ? ['RUNNING', 'ok'] : gn2?.enabled ? ['HOLDING', 'ok'] : ['OFF', 'idle'];
  if (point) {
    status.textContent = `HOLD · ${point.label}`;
    status.dataset.kind = 'holding';
  } else if (seq) {
    status.textContent = sequenceStatusLine(seq) || 'Running';
    status.dataset.kind = 'active';
  } else if (hard) {
    status.textContent = hard;
    status.dataset.kind = 'blocked';
  } else {
    status.textContent = gn2?.enabled ? `GN2 loop on, holding ${fmtValue(gn2.setpoint, d)} psi · Start runs the sequence` : 'Ready · Start runs the COPV press sequence';
    status.dataset.kind = 'ready';
  }

  const btn = q('.press-proceed');
  const label = point ? 'Proceed' : seq ? 'Running…' : 'Start';
  btn.textContent = label;
  btn.dataset.token = point?.token ?? '';
  btn.disabled = busy || (point ? !bus.connected : Boolean(seq) || Boolean(hard));
  btn.classList.toggle('accent', !btn.disabled);
  btn.title = point ? 'Answer the hold point (hold SHIFT)' : 'Start the COPV press sequence (hold SHIFT)';
  void shiftHeld;

  const iso = snap.isolation;
  const stopBtn = q('.press-stop');
  stopBtn.disabled = busy || !(seq || gn2?.enabled || bus.valveState(iso) === 'open');
  stopBtn.title = `Halt the sequence, turn the GN2 loop off and close ${valveName(iso)}. The bus keeps what it has.`;
  const ventOpen = bus.valveState(snap.vent || 'GN2-VENT') === 'open';
  const ventBtn = q('.press-vent');
  ventBtn.disabled = busy;
  ventBtn.textContent = ventOpen ? 'Seal Vent' : 'Vent';
  ventBtn.classList.toggle('danger', !ventOpen);
}

async function startOrProceed(e) {
  if (busy) return;
  const a = assessScript();
  if (a.point) {
    // The token of the hold on the screen, so a click on a hold that has moved on releases nothing.
    const token = e.currentTarget?.dataset?.token || a.point.token;
    if (!shiftGate(e, 'proceed past the hold point')) return;
    busy = true;
    try { await bus.proceedSequence(token); } finally { busy = false; }
    return;
  }
  if (a.seq || a.hard) return;
  if (!shiftGate(e, 'start the COPV press sequence')) return;
  const info = (bus.state?.scriptSequences || []).find((s) => s.id === a.snap.sequence);
  if (a.snap.confirm || info?.confirm) {
    const ok = await confirmAction({
      title: `Run "${info?.name ?? 'COPV press'}"?`,
      message: 'The ground station opens the GN2 press valve and waits at each step for PROCEED before it raises the setpoint.',
      confirmLabel: 'START',
    });
    if (!ok) return;
  }
  busy = true;
  try { await bus.startSequence(a.snap.sequence); } finally { busy = false; }
}

/** Stop is the safe direction, so it takes no SHIFT. */
async function stopRun() {
  if (busy) return;
  busy = true;
  try { await bus.post('/api/press-step', { stop: true, reason: 'stopped by operator' }); }
  finally { busy = false; }
}

async function vent(e) {
  if (busy) return;
  const ventId = ps()?.vent || 'GN2-VENT';
  const open = bus.valveState(ventId) === 'open';
  // Sealing is away from the vent's safe state, so it takes SHIFT. Venting never does.
  if (open && !shiftGate(e, `seal ${valveName(ventId)}`)) return;
  busy = true;
  try {
    if (open) await bus.commandValve(ventId, 'closed');
    else {
      const res = await bus.post('/api/press-step', { vent: true });
      if (res.ok) toast('Venting: the sequence is halted, the GN2 loop is off and GN2 VENT is open', 'info', 3000);
    }
  } finally { busy = false; }
}
