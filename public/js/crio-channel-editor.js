/* crio-channel-editor.js — the Config page's Channels tab on --driver=crio.
 *
 * On the cRIO the wiring is the `crio` section of a hardware file: which
 * module and channel each sensor is on, which relay line switches each valve,
 * which NI-9205 channel measures each coil, the ARM and dead-man lines, and
 * the module slots. This edits that section (through crio-wiring-model.js) and
 * nothing else; the drag-and-drop board for the legacy cDAQ + PANDA wiring is
 * channel-editor.js and is not mounted on these drivers.
 *
 * Nothing here is saved by itself. It edits the page's wiring draft; Save &
 * Apply validates it with the server (the same rules the controller applies),
 * refuses it while ARMED, backs the file up first, and then sends the
 * controller a new bundle that carries it (the controller holds it until the
 * stand is disarmed if need be).
 *
 * "Not assigned" is a normal, legal state and is shown as one: a sensor with no
 * channel reads invalid, and a valve with no relay line can never be energized.
 */
import { el, clear, toast } from './util.js';
import {
  CRIO_ROLES, CRIO_SLOTS, CRIO_PRODUCTS, TC_TYPES, COIL_RANGES_V, DEFAULT_SHUNT_OHMS,
  validateCrioWiring, modulesFor, moduleById, moduleByRole, channelsOf, productOf, sensorOnChannel,
  sensorAssignment, ownerOfLine, ownerOfSense, setSensorChannel, setSensorMeta, setValveLine, setSpecialLine,
  setValveSense, setModuleSlot, setModuleField, crioSummary,
} from './crio-wiring-model.js';

const NONE = '';

/**
 * @param getDraft    () => the stand config draft
 * @param getWiring   () => { available, file, hardware } (hardware is the draft)
 * @param markDirty   () => void
 */
export function createCrioChannelEditor({ getDraft, getWiring, markDirty }) {
  let view = 'sensors';          // 'sensors' | 'valves' | 'modules'
  let host = null;

  const hw = () => getWiring()?.hardware ?? null;
  const crio = () => hw()?.crio ?? null;

  function commit() {
    markDirty();
    render();
  }

  // ----------------------------------------------------------- helpers --

  const field = (label, control, hint) => el('label.ch-field', {},
    el('span.ch-field-label', { text: label }), control,
    hint ? el('span.ch-field-hint', { text: hint }) : null);

  const select = (options, value, onChange, cls = '') => el('select', { class: cls, onchange: (e) => onChange(e.target.value) },
    options.map(([v, label]) => el('option', { value: v, text: label, selected: String(v) === String(value ?? NONE) })));

  function num(value, onChange, { placeholder = '', min, step = 'any', cls = 'mono' } = {}) {
    return el('input', {
      type: 'number', step, min, value: Number.isFinite(value) ? String(value) : '', placeholder, class: cls,
      onchange: (e) => {
        if (e.target.value === '') { onChange(null); return; }
        const v = e.target.valueAsNumber;
        if (Number.isFinite(v)) onChange(v); else e.target.value = Number.isFinite(value) ? String(value) : '';
      },
    });
  }

  const moduleLabel = (m) => `${m.id} — ${productOf(m)}${m.slot != null ? `, slot ${m.slot}` : ', slot not set'}`;
  const status = (ok, yes, no) => el(`span.crio-status.${ok ? 'ok' : 'unassigned'}`, { text: ok ? yes : no });

  // -------------------------------------------------------------- views --

  function mount(target) {
    host = target;
    render();
  }

  function render() {
    if (!host) return;
    clear(host);
    const wiring = getWiring();
    if (!wiring?.available || !crio()) {
      host.append(el('div.ch-editor', {}, el('p.ch-note.warn', {
        text: 'No cRIO wiring file is loaded. Start the server with --hardware-config=config/hardware-crio.json '
          + '(copy config/hardware-crio.example.json and fill it in) and this tab edits it.',
      })));
      return;
    }
    const cfg = getDraft();
    const sum = crioSummary(hw(), cfg);
    const problems = validateCrioWiring(hw(), cfg);

    host.append(el('div.ch-editor.crio', {},
      el('div.ch-toolbar', {},
        el('div.seg', {},
          tab('sensors', `Sensors (${sum.sensorsAssigned}/${sum.sensors})`),
          tab('valves', `Valves & lines (${sum.valvesWired}/${sum.valves} wired)`),
          tab('modules', `Modules (${crio().modules.length})`)),
        el('span.ch-wiring', { title: 'Saving refuses while ARMED, backs this file up, then sends the controller a new bundle.' },
          el('span', { text: `${wiring.file} · crio` }))),
      problems.length
        ? el('div.crio-problems', {},
          el('strong', { text: `${problems.length} problem${problems.length === 1 ? '' : 's'} - the controller would refuse this wiring:` }),
          el('ul', {}, problems.slice(0, 8).map((p) => el('li', { text: p })),
            problems.length > 8 ? el('li', { text: `...and ${problems.length - 8} more` }) : null))
        : null,
      view === 'sensors' ? sensorsPanel(cfg) : view === 'valves' ? valvesPanel(cfg) : modulesPanel()));
  }

  const tab = (id, label) => el('button', {
    type: 'button', class: view === id ? 'active' : '', text: label,
    onclick: () => { view = id; render(); },
  });

  // ------------------------------------------------------------ sensors --

  function sensorsPanel(cfg) {
    const rows = cfg.sensors.map((s) => sensorRow(s));
    return el('div.crio-panel', {},
      el('p.ch-note', {
        text: 'Pick the module and channel each sensor is on. Put the bang-bang regulator PTs on the fast NI-9208 (ptFast). '
          + 'A sensor with no channel is not an error: it reads invalid, with the reason, until it is wired.',
      }),
      el('div.crio-table.sensors', {},
        el('div.crio-head', {}, ...['Sensor', 'Module', 'Channel', 'Calibration', ''].map((t) => el('span', { text: t }))),
        rows));
  }

  function sensorRow(s) {
    const c = crio();
    const entry = c.sensors?.[s.id] ?? {};
    const asg = sensorAssignment(hw(), s.id);
    const mods = modulesFor(hw(), s.kind);
    const current = entry.module != null ? moduleById(hw(), entry.module) : null;
    const options = [[NONE, 'Not assigned'], ...mods.map((m) => [m.id, moduleLabel(m)])];
    if (current && !mods.includes(current)) options.push([current.id, `${moduleLabel(current)} (cannot carry ${s.kind})`]);
    if (entry.module != null && !current) options.push([entry.module, `${entry.module} (not in the module list)`]);

    const modSel = select(options, entry.module ?? NONE, (id) => {
      if (!id) { setSensorChannel(hw(), s.id, null, null); commit(); return; }
      const mod = moduleById(hw(), id);
      const free = channelsOf(mod).find((ch) => !sensorOnChannel(hw(), id, ch));
      if (free == null) { toast(`Every channel of ${id} is in use`, 'error'); render(); return; }
      setSensorChannel(hw(), s.id, id, free);
      commit();
    }, asg ? '' : 'unassigned');

    let chanCell = el('span.crio-faint', { text: '—' });
    if (current) {
      const opts = channelsOf(current).map((ch) => {
        const on = sensorOnChannel(hw(), current.id, ch);
        return [String(ch), `ai${ch}${on && on !== s.id ? ` — ${on} (swap out)` : ''}`];
      });
      if (entry.channel == null) opts.unshift([NONE, 'choose...']);
      chanCell = select(opts, entry.channel == null ? NONE : String(entry.channel), (v) => {
        if (v === NONE) return;
        const displaced = setSensorChannel(hw(), s.id, current.id, Number(v));
        if (displaced) toast(`${displaced} is no longer wired - give it a channel`, 'warn', 6000);
        commit();
      });
    }

    return el('div.crio-row', {},
      el('span.crio-id', {}, el('strong', { text: s.id }), el('small', { text: s.name || '' })),
      modSel,
      chanCell,
      el('div.crio-meta', {}, sensorMeta(s, entry, current)),
      status(Boolean(asg), 'assigned', 'unassigned'));
  }

  function sensorMeta(s, entry, mod) {
    const set = (patch) => { setSensorMeta(hw(), s.id, patch); commit(); };
    const role = mod?.role;
    if (s.kind === 'temperature' || role === 'tc') {
      return [
        field('Type', select(TC_TYPES.map((t) => [t, `Type ${t}`]), String(entry.type ?? 'K').toUpperCase(), (t) => set({ type: t }))),
        field('Offset (°F)', num(entry.offset, (v) => set({ offset: v ?? 0 }))),
      ];
    }
    if (s.kind === 'force' || role === 'lc') {
      return [
        field('Slope (lbf per V/V)', num(entry.slope, (v) => set({ slope: v ?? undefined }), { placeholder: 'or certificate' })),
        field('Offset (lbf)', num(entry.offset, (v) => set({ offset: v ?? 0 }))),
        field('Capacity (lbf)', num(entry.capacityLbf, (v) => set({ capacityLbf: v ?? undefined }), { min: 0 })),
        field('Rated (mV/V)', num(entry.ratedMvPerV, (v) => set({ ratedMvPerV: v ?? undefined }), { min: 0 })),
        field('Excitation (V)', num(entry.excitationV, (v) => set({ excitationV: v ?? undefined }), { min: 0 })),
        field('Bridge (ohm)', num(entry.bridgeOhms, (v) => set({ bridgeOhms: v ?? undefined }), { min: 0 })),
      ];
    }
    return [
      field('Span max (psi at 20 mA)', num(entry.maxPsi, (v) => set({ maxPsi: v ?? undefined }), { min: 0, placeholder: 'required' })),
      field('Zero (mA)', num(entry.zeroMa, (v) => set({ zeroMa: v ?? undefined }), { placeholder: '4' })),
    ];
  }

  // ------------------------------------------------------------- valves --

  function lineOptions(except) {
    const out = [[NONE, 'Not assigned']];
    for (const n of CRIO_PRODUCTS['NI-9476'].lines) {
      const on = ownerOfLine(hw(), n, except);
      out.push([String(n), `line ${n}${on ? ` — ${on} (swap out)` : ''}`]);
    }
    return out;
  }

  function valvesPanel(cfg) {
    const c = crio();
    const relays = moduleByRole(hw(), 'relays');
    const sense = moduleByRole(hw(), 'coilSense');
    const special = (which, label, hint) => field(label,
      select(lineOptions(which), c[which] == null ? NONE : String(c[which]), (v) => {
        const lost = setSpecialLine(hw(), which, v === NONE ? null : Number(v));
        if (lost) toast(`${lost} lost line ${c[which]} - give it another`, 'warn', 6000);
        commit();
      }, c[which] == null ? 'unassigned' : ''), hint);

    return el('div.crio-panel', {},
      el('div.crio-special', {},
        special('armLine', 'ARM relay line', c.armLine == null
          ? 'Unassigned: the controller REFUSES to arm. The ARM relay powers every other relay.'
          : 'Drives the ARM relay, which powers every valve relay.'),
        special('deadmanLine', 'Dead-man line', c.deadmanLine == null
          ? 'Unassigned: no dead-man toggle is driven.'
          : 'Toggled every scan; a stalled controller stops it.')),
      !relays ? el('p.ch-note.warn', { text: 'This wiring has no module with the role "relays"; add the NI-9476 on the Modules tab.' }) : null,
      el('p.ch-note', {
        text: 'A valve with no relay line can never be energized: any command that would power it is refused. '
          + 'Polarity (normally open) comes from the stand config, not from here. Coil sense is the NI-9205 differential '
          + 'channel across that coil\'s shunt.' + (sense ? '' : ' No coilSense module is declared.'),
      }),
      el('div.crio-table.valves', {},
        el('div.crio-head', {}, ...['Valve', 'Relay line', 'Coil sense channel', 'Shunt (ohm)', ''].map((t) => el('span', { text: t }))),
        cfg.valves.map((v) => valveRow(v))));
  }

  function valveRow(v) {
    const c = crio();
    const entry = c.valves?.[v.id] ?? {};
    const wired = entry.line != null;
    const lineSel = select(lineOptions(v.id), wired ? String(entry.line) : NONE, (val) => {
      const lost = setValveLine(hw(), v.id, val === NONE ? null : Number(val));
      if (lost) toast(`${lost} lost its line - give it another`, 'warn', 6000);
      commit();
    }, wired ? '' : 'unassigned');

    const senseOpts = [[NONE, 'Not assigned']];
    for (const n of CRIO_PRODUCTS['NI-9205'].channels) {
      const on = ownerOfSense(hw(), n, v.id);
      senseOpts.push([String(n), `ai${n}${on ? ` — ${on} (swap out)` : ''}`]);
    }
    const senseSel = select(senseOpts, entry.senseChannel == null ? NONE : String(entry.senseChannel), (val) => {
      const lost = setValveSense(hw(), v.id, val === NONE ? null : Number(val));
      if (lost) toast(`${lost} lost its coil sense - give it another`, 'warn', 6000);
      commit();
    });
    const shunt = entry.senseChannel != null
      ? num(entry.shuntOhms ?? DEFAULT_SHUNT_OHMS, (val) => { setValveSense(hw(), v.id, entry.senseChannel, val ?? DEFAULT_SHUNT_OHMS); commit(); }, { min: 0 })
      : el('span.crio-faint', { text: '—' });

    return el('div.crio-row', {},
      el('span.crio-id', {}, el('strong', { text: v.id }),
        el('small', { text: `${v.name || ''}${v.normallyOpen ? ' · normally open' : ''}` })),
      lineSel, senseSel, shunt,
      status(wired, 'wired', 'CANNOT be energized'));
  }

  // ------------------------------------------------------------ modules --

  function modulesPanel() {
    const c = crio();
    const rows = c.modules.map((m) => {
      const slots = [[NONE, 'Not assigned']];
      for (let n = 1; n <= CRIO_SLOTS; n++) {
        const other = c.modules.find((x) => x.id !== m.id && x.slot === n);
        slots.push([String(n), `Slot ${n}${other ? ` — ${other.id} (swap out)` : ''}`]);
      }
      const assigned = Object.values(c.sensors || {}).filter((s) => s.module === m.id && s.channel != null).length
        + (m.role === 'relays' ? Object.values(c.valves || {}).filter((v) => v.line != null).length : 0)
        + (m.role === 'coilSense' ? Object.values(c.valves || {}).filter((v) => v.senseChannel != null).length : 0);
      const extras = [];
      if (m.role !== 'tc' && m.role !== 'relays') {
        extras.push(field('Rate (Hz / channel)', num(m.rateHz, (v) => { setModuleField(hw(), m.id, 'rateHz', v); commit(); }, { min: 0, placeholder: 'default' }),
          'The achievable rate is a Phase 0.5 measurement.'));
      }
      if (m.role === 'coilSense') {
        extras.push(field('Input range (± V)', select(COIL_RANGES_V.map((r) => [String(r), `±${r} V`]), String(m.rangeV ?? 1),
          (v) => { setModuleField(hw(), m.id, 'rangeV', Number(v)); commit(); }), '±1 V across 0.1 ohm reads up to 10 A.'));
      }
      return el('div.crio-row.mod', {},
        el('span.crio-id', {}, el('strong', { text: m.id }), el('small', { text: CRIO_ROLES[m.role]?.label ?? m.role })),
        select(slots, m.slot == null ? NONE : String(m.slot), (v) => {
          const lost = setModuleSlot(hw(), m.id, v === NONE ? null : Number(v));
          if (lost) toast(`${lost} lost its slot - set it again`, 'warn', 6000);
          commit();
        }, m.slot == null ? 'unassigned' : ''),
        el('span.crio-faint', { text: `${productOf(m)} · ${assigned ? `${assigned} channel${assigned === 1 ? '' : 's'} assigned` : 'nothing assigned'}` }),
        el('div.crio-meta', {}, extras));
    });
    return el('div.crio-panel', {},
      el('p.ch-note', {
        text: `Seven modules need an 8-slot chassis. The controller finds each module by its model and uses the slot as the fallback, so a slot is only required `
          + 'where two modules share a model (the two NI-9208s, the two NI-9211s) and have channels assigned.',
      }),
      el('div.crio-table.modules', {},
        el('div.crio-head', {}, ...['Module', 'Slot', 'Model', 'Settings'].map((t) => el('span', { text: t }))),
        rows));
  }

  return {
    mount,
    saved() {},
    reset() {},
  };
}
