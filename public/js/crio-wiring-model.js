/* crio-wiring-model.js — the `crio` section of a hardware file: which module
 * and channel each sensor, valve coil and relay is on, for --driver=crio.
 *
 * Pure (no DOM): the Config page's cRIO channel editor makes these edits, the
 * server checks the result with the same rules before it writes anything, and
 * the controller re-checks it (crio/controller/wiring.py is the same rules in
 * Python; the two are kept in step by tests that load the same example file).
 *
 *   {
 *     chassis: 'cRIO1',
 *     modules: [{ id, role, product, slot|null, rateHz?, staleS?, rangeV?, excitationV?, bridgeOhms?, device? }],
 *     sensors: { PT1: { module: 'pt'|null, channel: 3|null, ...metadata } },
 *     valves:  { 'SV-X': { line: 5|null, senseChannel: 2|null, shuntOhms: 0.1 } },
 *     armLine: 0|null, deadmanLine: 1|null,
 *   }
 *
 * Every assignment may be null. A null is "not wired yet", it is legal, and the
 * controller says exactly what is unassigned: a valve with no relay line can
 * never be energized. Keys starting with "_" are comments, kept by the file and
 * dropped from what goes to the controller (resolveCrio).
 */

/** Which product each role needs. */
export const CRIO_ROLES = {
  relays: { product: 'NI-9476', label: 'Relays (NI-9476)' },
  coilSense: { product: 'NI-9205', label: 'Coil current (NI-9205)' },
  pt: { product: 'NI-9208', label: 'PTs (NI-9208)' },
  ptFast: { product: 'NI-9208', label: 'Fast PTs (NI-9208)' },
  tc: { product: 'NI-9211', label: 'Thermocouples (NI-9211)' },
  lc: { product: 'NI-9237', label: 'Load cells (NI-9237)' },
};

export const SENSOR_ROLES = ['pt', 'ptFast', 'tc', 'lc'];

const range = (a, b) => Array.from({ length: b - a }, (_, i) => a + i);

/**
 * Inputs and outputs per product. The NI-9205's are its DIFFERENTIAL inputs
 * (ai0-7 and ai16-23): from memory of its manual, to be checked in NI MAX.
 */
export const CRIO_PRODUCTS = {
  'NI-9476': { lines: range(0, 32) },
  'NI-9205': { channels: [...range(0, 8), ...range(16, 24)] },
  'NI-9208': { channels: range(0, 16) },
  'NI-9211': { channels: range(0, 4) },
  'NI-9237': { channels: range(0, 4) },
};

/** The largest cRIO chassis; seven modules need this one. */
export const CRIO_SLOTS = 8;
export const TC_TYPES = ['K', 'J', 'T', 'E', 'N', 'R', 'S', 'B'];
export const COIL_RANGES_V = [0.2, 1, 5, 10];
export const DEFAULT_SHUNT_OHMS = 0.1;

/** Which sensor kinds a module role can carry. A kind not listed (flow, level, voltage) rides a 4-20 mA input. */
const KIND_ROLES = { pressure: ['pt', 'ptFast'], temperature: ['tc'], force: ['lc'] };

const isInt = (x) => Number.isInteger(x);
const isNum = (x) => typeof x === 'number' && Number.isFinite(x);
const isObj = (x) => x && typeof x === 'object' && !Array.isArray(x);

/** The wiring without any "_comment" keys, at every depth: what goes in the bundle. */
export function stripComments(value) {
  if (Array.isArray(value)) return value.map(stripComments);
  if (isObj(value)) {
    return Object.fromEntries(Object.entries(value)
      .filter(([k]) => !k.startsWith('_'))
      .map(([k, v]) => [k, stripComments(v)]));
  }
  return value;
}

/** The `crio` section of a hardware file, resolved for the controller; null when there is none. */
export function resolveCrio(hw) {
  return isObj(hw?.crio) ? stripComments(hw.crio) : null;
}

export function productOf(m) {
  const digits = /(\d{4})/.exec(String(m?.product ?? ''));
  return digits ? `NI-${digits[1]}` : CRIO_ROLES[m?.role]?.product;
}

/** The module with this id, or undefined. */
export const moduleById = (hw, id) => (hw?.crio?.modules || []).find((m) => m.id === id);

/** The module that has this role (the first one), or undefined. */
export const moduleByRole = (hw, role) => (hw?.crio?.modules || []).find((m) => m.role === role);

/** Is `kind` of sensor allowed on a module with this role? */
export function roleSuits(role, kind) {
  const roles = KIND_ROLES[kind];
  return roles ? roles.includes(role) : (role === 'pt' || role === 'ptFast');
}

/** Modules that can carry a sensor of this kind, in file order. */
export function modulesFor(hw, kind) {
  return (hw?.crio?.modules || []).filter((m) => SENSOR_ROLES.includes(m.role) && roleSuits(m.role, kind));
}

/** Channel numbers a module offers, for its product. */
export function channelsOf(mod) {
  return CRIO_PRODUCTS[productOf(mod)]?.channels ?? [];
}

/** "NI-9208 ai3" style label of an assignment. */
export function channelLabel(mod, channel) {
  return mod ? `${mod.id} ai${channel}` : '';
}

/** Where a sensor is wired: { module, channel } or null. */
export function sensorAssignment(hw, sensorId) {
  const s = hw?.crio?.sensors?.[sensorId];
  return s && s.module != null && s.channel != null ? { module: s.module, channel: s.channel } : null;
}

/** Who holds a module channel: the sensor id, or null. */
export function sensorOnChannel(hw, moduleId, channel) {
  for (const [id, s] of Object.entries(hw?.crio?.sensors || {})) {
    if (s.module === moduleId && s.channel === channel) return id;
  }
  return null;
}

/** Who holds a relay line (a valve id, 'armLine' or 'deadmanLine'), or null. */
export function ownerOfLine(hw, line, except) {
  const c = hw?.crio;
  if (!c) return null;
  for (const [id, v] of Object.entries(c.valves || {})) if (v.line === line && id !== except) return id;
  if (c.armLine === line && except !== 'armLine') return 'armLine';
  if (c.deadmanLine === line && except !== 'deadmanLine') return 'deadmanLine';
  return null;
}

/** Who holds a coil-sense channel, or null. */
export function ownerOfSense(hw, channel, except) {
  for (const [id, v] of Object.entries(hw?.crio?.valves || {})) if (v.senseChannel === channel && id !== except) return id;
  return null;
}

/** Default metadata for a new sensor of this kind (nothing guessed that a wrong guess would hide). */
export function defaultSensorMeta(kind) {
  if (kind === 'temperature') return { type: 'K', offset: 0 };
  if (kind === 'force') return { slope: null, offset: 0, capacityLbf: null, ratedMvPerV: null, excitationV: 10, bridgeOhms: 350 };
  return { maxPsi: null, zeroMa: 4 };
}

/**
 * Make the wiring have an entry for every sensor and valve of the stand, and
 * none for ids the stand no longer has. New entries are unassigned. Returns
 * true if anything changed.
 */
export function syncCrioEntries(hw, cfg) {
  const c = hw?.crio;
  if (!c) return false;
  let changed = false;
  c.sensors ??= {};
  c.valves ??= {};
  const sensorIds = new Set((cfg?.sensors || []).map((s) => s.id));
  const valveIds = new Set((cfg?.valves || []).map((v) => v.id));
  for (const s of cfg?.sensors || []) {
    if (!c.sensors[s.id]) { c.sensors[s.id] = { module: null, channel: null, ...defaultSensorMeta(s.kind) }; changed = true; }
  }
  for (const v of cfg?.valves || []) {
    if (!c.valves[v.id]) { c.valves[v.id] = { line: null, senseChannel: null, shuntOhms: DEFAULT_SHUNT_OHMS }; changed = true; }
  }
  for (const id of Object.keys(c.sensors)) if (!sensorIds.has(id)) { delete c.sensors[id]; changed = true; }
  for (const id of Object.keys(c.valves)) if (!valveIds.has(id)) { delete c.valves[id]; changed = true; }
  return changed;
}

/** Give a sensor or valve a new id everywhere the wiring names it. */
export function renameInCrio(hw, oldId, newId) {
  const c = hw?.crio;
  if (!c) return;
  for (const key of ['sensors', 'valves']) {
    if (c[key]?.[oldId] !== undefined) { c[key][newId] = c[key][oldId]; delete c[key][oldId]; }
  }
}

/** Forget an id the stand no longer has. */
export function removeFromCrio(hw, id) {
  const c = hw?.crio;
  if (!c) return;
  if (c.sensors) delete c.sensors[id];
  if (c.valves) delete c.valves[id];
}

/**
 * Wire a sensor to a module channel, or unwire it (module null). Whatever
 * already held that channel is unwired; returns its id, or null.
 */
export function setSensorChannel(hw, sensorId, moduleId, channel) {
  const c = hw.crio;
  const s = (c.sensors[sensorId] ??= { module: null, channel: null });
  if (moduleId == null || channel == null) {
    s.module = moduleId ?? null;      // a module with no channel yet is a half-made choice, kept for the form
    s.channel = null;
    return null;
  }
  const displaced = sensorOnChannel(hw, moduleId, channel);
  if (displaced && displaced !== sensorId) { c.sensors[displaced].module = null; c.sensors[displaced].channel = null; }
  s.module = moduleId;
  s.channel = channel;
  return displaced && displaced !== sensorId ? displaced : null;
}

/** Set fields of a sensor's metadata; null/undefined/'' removes optional ones. */
export function setSensorMeta(hw, sensorId, patch) {
  const s = (hw.crio.sensors[sensorId] ??= { module: null, channel: null });
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined || v === '') delete s[k]; else s[k] = v;
  }
}

/** Put a valve on a relay line (null unassigns). Returns the id that lost the line, or null. */
export function setValveLine(hw, valveId, line) {
  const c = hw.crio;
  const v = (c.valves[valveId] ??= { line: null, senseChannel: null, shuntOhms: DEFAULT_SHUNT_OHMS });
  if (line == null) { v.line = null; return null; }
  const holder = ownerOfLine(hw, line, valveId);
  if (holder) {
    if (holder === 'armLine' || holder === 'deadmanLine') c[holder] = null;
    else c.valves[holder].line = null;
  }
  v.line = line;
  return holder;
}

/** Set armLine or deadmanLine. Returns the id that lost the line, or null. */
export function setSpecialLine(hw, which, line) {
  const c = hw.crio;
  if (line == null) { c[which] = null; return null; }
  const holder = ownerOfLine(hw, line, which);
  if (holder) {
    if (holder === 'armLine' || holder === 'deadmanLine') c[holder] = null;
    else c.valves[holder].line = null;
  }
  c[which] = line;
  return holder;
}

/** Put a valve's coil sense on an NI-9205 channel (null unassigns). Returns who lost it, or null. */
export function setValveSense(hw, valveId, channel, shuntOhms) {
  const c = hw.crio;
  const v = (c.valves[valveId] ??= { line: null, senseChannel: null, shuntOhms: DEFAULT_SHUNT_OHMS });
  if (shuntOhms !== undefined) v.shuntOhms = shuntOhms;
  if (channel == null) { v.senseChannel = null; return null; }
  const holder = ownerOfSense(hw, channel, valveId);
  if (holder) c.valves[holder].senseChannel = null;
  v.senseChannel = channel;
  return holder;
}

/** Move a module to a slot (null = unassigned). Returns the id of a module that was there (it becomes unassigned), or null. */
export function setModuleSlot(hw, moduleId, slot) {
  const mods = hw.crio.modules;
  const m = mods.find((x) => x.id === moduleId);
  if (!m) return null;
  let other = null;
  if (slot != null) {
    other = mods.find((x) => x.id !== moduleId && x.slot === slot) ?? null;
    if (other) other.slot = null;
  }
  m.slot = slot;
  return other ? other.id : null;
}

/** Set (or with null/'' clear) an optional module field such as rateHz or rangeV. */
export function setModuleField(hw, moduleId, key, value) {
  const m = hw.crio.modules.find((x) => x.id === moduleId);
  if (!m) return;
  if (value === null || value === undefined || value === '') delete m[key]; else m[key] = value;
}

/** Counts for the editor's header: what is assigned and what is not. */
export function crioSummary(hw, cfg) {
  const c = hw?.crio;
  const sensors = (cfg?.sensors || []).map((s) => s.id);
  const valves = (cfg?.valves || []).map((v) => v.id);
  return {
    sensors: sensors.length,
    sensorsAssigned: sensors.filter((id) => sensorAssignment(hw, id)).length,
    valves: valves.length,
    valvesWired: valves.filter((id) => c?.valves?.[id]?.line != null).length,
    valvesSensed: valves.filter((id) => c?.valves?.[id]?.senseChannel != null).length,
    armLine: c?.armLine ?? null,
    deadmanLine: c?.deadmanLine ?? null,
  };
}

/** The inventory the server reports with GET /api/hardware: the modules and what each can offer. */
export function crioInventory(hw) {
  return (hw?.crio?.modules || []).map((m) => ({
    id: m.id,
    role: m.role,
    product: productOf(m),
    slot: m.slot ?? null,
    channels: CRIO_PRODUCTS[productOf(m)]?.channels ?? null,
    lines: CRIO_PRODUCTS[productOf(m)]?.lines ?? null,
  }));
}

/**
 * Problems with a wiring file against the stand config it will drive. The same
 * rules as crio/controller/wiring.py, so a file this accepts is a file the
 * controller accepts. Nulls are never a problem.
 */
export function validateCrioWiring(hw, cfg) {
  const errors = [];
  if (!isObj(hw)) return ['hardware config is not an object'];
  const c = hw.crio;
  if (!isObj(c)) return ['hardware config has no crio section'];
  if (!Array.isArray(c.modules)) return ['crio.modules must be a list'];

  const ids = new Set();
  const good = [];
  c.modules.forEach((m, i) => {
    if (!isObj(m) || typeof m.id !== 'string' || !m.id) { errors.push(`crio.modules[${i}] needs a string id`); return; }
    const at = `module ${m.id}`;
    if (ids.has(m.id)) { errors.push(`${at}: id is used twice`); return; }
    ids.add(m.id);
    if (!CRIO_ROLES[m.role]) { errors.push(`${at}: role must be one of ${Object.keys(CRIO_ROLES).join(', ')}`); return; }
    const want = CRIO_ROLES[m.role].product;
    const got = m.product == null ? want : productOf(m);
    if (got !== want) { errors.push(`${at}: role ${m.role} needs a ${want}, not ${m.product}`); return; }
    if (m.slot != null && (!isInt(m.slot) || m.slot < 1 || m.slot > CRIO_SLOTS)) errors.push(`${at}: slot must be 1-${CRIO_SLOTS} or null`);
    for (const key of ['rateHz', 'staleS', 'rangeV', 'excitationV', 'bridgeOhms']) {
      if (m[key] != null && !(isNum(m[key]) && m[key] > 0)) errors.push(`${at}: ${key} must be a positive number`);
    }
    if (m.rangeV != null && isNum(m.rangeV) && !COIL_RANGES_V.includes(m.rangeV)) errors.push(`${at}: rangeV must be one of ${COIL_RANGES_V.join(', ')}`);
    good.push(m);
  });
  const slots = new Map();
  for (const m of good) {
    if (isInt(m.slot)) {
      if (slots.has(m.slot)) errors.push(`modules ${slots.get(m.slot)} and ${m.id} are both in slot ${m.slot}`);
      slots.set(m.slot, m.id);
    }
  }
  for (const role of ['relays', 'coilSense']) {
    if (good.filter((m) => m.role === role).length > 1) errors.push(`only one module may have the role ${role}`);
  }
  const byId = new Map(good.map((m) => [m.id, m]));
  const ambiguous = (id) => {
    const m = byId.get(id);
    return good.filter((x) => productOf(x) === productOf(m)).length > 1 && m.slot == null && !m.device;
  };

  const sensorIds = new Set((cfg?.sensors || []).map((s) => s.id));
  const valveIds = new Map((cfg?.valves || []).map((v) => [v.id, v]));

  // ------------------------------------------------------------ sensors ----
  const seen = new Map();
  if (c.sensors != null && !isObj(c.sensors)) errors.push('crio.sensors must be an object');
  for (const [sid, s] of Object.entries(isObj(c.sensors) ? c.sensors : {})) {
    const at = `sensor ${sid}`;
    if (cfg && !sensorIds.has(sid)) errors.push(`crio.sensors: "${sid}" is not a defined sensor`);
    if (!isObj(s)) { errors.push(`${at} must be an object`); continue; }
    const { module: mid, channel: ch } = s;
    if ((mid == null) !== (ch == null)) errors.push(`${at}: give both module and channel, or neither`);
    if (mid != null) {
      const mod = byId.get(mid);
      if (!mod) errors.push(`${at}: module ${JSON.stringify(mid)} is not in the module list`);
      else if (!SENSOR_ROLES.includes(mod.role)) errors.push(`${at}: module ${mid} (role ${mod.role}) cannot carry a sensor`);
      else if (ch != null) {
        if (!isInt(ch) || !channelsOf(mod).includes(ch)) {
          errors.push(`${at}: channel ${JSON.stringify(ch)} is not an input of ${productOf(mod)} (valid: ${span(channelsOf(mod))})`);
        }
        if (ambiguous(mid)) errors.push(`${at}: module ${mid} shares its model with another module and has no slot, so it cannot be told apart - set its slot`);
        const key = `${mid}/${ch}`;
        if (seen.has(key)) errors.push(`${seen.get(key)} and ${sid} are both on ${mid} channel ${ch}`);
        seen.set(key, sid);
      }
    }
    const role = mid != null ? byId.get(mid)?.role : null;
    if (s.maxPsi != null && !(isNum(s.maxPsi) && s.maxPsi > 0)) errors.push(`${at}: maxPsi must be a positive number`);
    if (s.zeroMa != null && !isNum(s.zeroMa)) errors.push(`${at}: zeroMa must be a number`);
    if (s.type != null && !TC_TYPES.includes(String(s.type).toUpperCase())) errors.push(`${at}: thermocouple type must be one of ${TC_TYPES.join(', ')}`);
    for (const key of ['offset', 'slope', 'mechanicalGain']) {
      if (s[key] != null && !isNum(s[key])) errors.push(`${at}: ${key} must be a number`);
    }
    for (const key of ['capacityLbf', 'ratedMvPerV', 'excitationV', 'bridgeOhms']) {
      if (s[key] != null && !(isNum(s[key]) && s[key] > 0)) errors.push(`${at}: ${key} must be a positive number`);
    }
    if (role === 'lc' && s.capacityLbf != null && s.ratedMvPerV == null && s.slope == null) {
      errors.push(`${at}: give ratedMvPerV with capacityLbf (from the load cell's certificate)`);
    }
  }

  // ------------------------------------------------------------- valves ----
  const lines = new Map();
  const senses = new Map();
  let anyLine = false;
  let anySense = false;
  if (c.valves != null && !isObj(c.valves)) errors.push('crio.valves must be an object');
  for (const [vid, v] of Object.entries(isObj(c.valves) ? c.valves : {})) {
    const at = `valve ${vid}`;
    if (cfg && !valveIds.has(vid)) errors.push(`crio.valves: "${vid}" is not a defined valve`);
    if (!isObj(v)) { errors.push(`${at} must be an object`); continue; }
    if (v.line != null) {
      anyLine = true;
      if (!isInt(v.line) || !CRIO_PRODUCTS['NI-9476'].lines.includes(v.line)) errors.push(`${at}: line ${JSON.stringify(v.line)} is not an NI-9476 line (0-31)`);
      else if (lines.has(v.line)) errors.push(`${lines.get(v.line)} and ${vid} are both on relay line ${v.line}`);
      else lines.set(v.line, vid);
    }
    if (v.senseChannel != null) {
      anySense = true;
      const ok = CRIO_PRODUCTS['NI-9205'].channels;
      if (!isInt(v.senseChannel) || !ok.includes(v.senseChannel)) errors.push(`${at}: senseChannel ${JSON.stringify(v.senseChannel)} is not a differential NI-9205 input (${span(ok)})`);
      else if (senses.has(v.senseChannel)) errors.push(`${senses.get(v.senseChannel)} and ${vid} are both on coil-sense channel ${v.senseChannel}`);
      else senses.set(v.senseChannel, vid);
    }
    if (v.shuntOhms != null && !(isNum(v.shuntOhms) && v.shuntOhms > 0)) errors.push(`${at}: shuntOhms must be a positive number`);
  }
  for (const key of ['armLine', 'deadmanLine']) {
    const val = c[key];
    if (val == null) continue;
    anyLine = true;
    if (!isInt(val) || !CRIO_PRODUCTS['NI-9476'].lines.includes(val)) errors.push(`${key} ${JSON.stringify(val)} is not an NI-9476 line (0-31)`);
    else if (lines.has(val)) errors.push(`${key} is line ${val}, which ${lines.get(val)} uses`);
    else lines.set(val, key);
  }
  if (c.armLine != null && c.armLine === c.deadmanLine) errors.push('armLine and deadmanLine are the same line');

  const relays = good.filter((m) => m.role === 'relays');
  if (anyLine) {
    if (!relays.length) errors.push('relay lines are assigned but there is no module with the role relays');
    else if (ambiguous(relays[0].id)) errors.push('the relays module shares its model with another and has no slot - set its slot');
  }
  const sense = good.filter((m) => m.role === 'coilSense');
  if (anySense) {
    if (!sense.length) errors.push('coil-sense channels are assigned but there is no module with the role coilSense');
    else if (ambiguous(sense[0].id)) errors.push('the coilSense module shares its model with another and has no slot - set its slot');
  }
  return errors;
}

/** [0,1,2,3,16,17] -> "0-3, 16-17". */
function span(values) {
  const out = [];
  let start = null;
  let prev = null;
  for (const v of values) {
    if (start === null) { start = prev = v; } else if (v === prev + 1) { prev = v; } else { out.push([start, prev]); start = prev = v; }
  }
  if (start !== null) out.push([start, prev]);
  return out.map(([a, b]) => (a === b ? String(a) : `${a}-${b}`)).join(', ');
}
