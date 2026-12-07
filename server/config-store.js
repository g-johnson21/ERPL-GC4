/**
 * config-store.js — loads, validates, and hot-reloads config/stand.json.
 *
 * The config file is the single source of truth for the entire application.
 * Nothing about a particular stand should ever be hard-coded elsewhere.
 */
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
// Pure (no DOM): the browser and the server judge a keybind by the same rule.
import { keyProblem, gateProblems } from '../public/js/seq-model.js';
import { BB_SIDES, BB_MAX_PSI } from './hal/bb-protocol.js';
import { DEFAULT_OPS, opsProblems } from './ops.js';
import { cleanColor } from '../public/js/data-layout.js';

const VALID_VALVE_TYPES = ['solenoid', 'ball', 'butterfly', 'needle', 'igniter', 'motor'];
const VALID_SENSOR_KINDS = ['pressure', 'temperature', 'force', 'flow', 'level', 'voltage', 'other'];
const VALID_STATES = ['open', 'closed'];

export class ConfigStore extends EventEmitter {
  constructor(configPath) {
    super();
    this.path = path.resolve(configPath);
    this.config = null;
    this.load();
  }

  load() {
    const raw = fs.readFileSync(this.path, 'utf8');
    const parsed = JSON.parse(raw);
    const errors = validateConfig(parsed);
    if (errors.length) {
      throw new Error(`Invalid config ${this.path}:\n  - ${errors.join('\n  - ')}`);
    }
    const changed = this.install(normalizeConfig(parsed));
    warnRetiredKeys(parsed);
    return changed;
  }

  /**
   * Swap in a normalized config and report which top-level sections moved.
   *
   * The section list travels with every reload because a browser cannot work
   * it out for itself and cannot do without it: `autosequences` can be taken
   * in place, and every other section changes what a control already on screen
   * MEANS. Computed here rather than at the route, so a hand edit picked up by
   * POST /api/config/reload carries it just as a Save & Apply does.
   */
  install(next) {
    const changed = this.config ? diffSections(this.config, next) : [];
    this.config = next;
    return changed;
  }

  /** Validate + write + hot reload. Returns {ok, errors}. */
  save(newConfig, { backup = true } = {}) {
    const errors = validateConfig(newConfig);
    if (errors.length) return { ok: false, errors };

    // Keep a timestamped backup so a bad edit at the pad is always recoverable.
    // Named and pruned per config file: with more than one stand in config/,
    // a busy session editing one must not age the other's backups out.
    if (backup) try {
      const backupDir = path.join(path.dirname(this.path), 'backups');
      fs.mkdirSync(backupDir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const base = path.basename(this.path, '.json');
      fs.copyFileSync(this.path, path.join(backupDir, `${base}.${stamp}.json`));
      pruneBackups(backupDir, base, 20);
    } catch (err) {
      console.warn('[config] backup failed:', err.message);
    }

    fs.writeFileSync(this.path, JSON.stringify(newConfig, null, 2) + '\n', 'utf8');
    const changed = this.install(normalizeConfig(newConfig));
    this.emit('reload', this.config, changed);
    return { ok: true, errors: [], changed };
  }

  /**
   * Set one top-level section of the file as written (not the normalized
   * copy, so no defaults are baked in) and hot reload. No backup: this is for
   * the OP list, edited many times a day, which would otherwise age every
   * real config backup out of the folder.
   */
  saveSection(key, value) {
    const raw = JSON.parse(fs.readFileSync(this.path, 'utf8'));
    return this.save({ ...raw, [key]: value }, { backup: false });
  }

  reload() {
    const changed = this.load();
    this.emit('reload', this.config, changed);
    return this.config;
  }

  /**
   * Which top-level sections `next` would change, compared to what is running.
   *
   * Used to decide whether a save is safe while the stand is armed: retiming a
   * countdown is, rewiring a valve channel is not. Both sides are normalized
   * first, so the defaults this store fills in are never mistaken for edits,
   * and key order is ignored, so a re-serialized file is not a "change".
   */
  changedSections(next) {
    return diffSections(this.config, normalizeConfig(next));
  }

  get() { return this.config; }
  valve(id) { return this.config.valves.find((v) => v.id === id); }
  sensor(id) { return this.config.sensors.find((s) => s.id === id); }
  controller(id) { return this.config.bangbang.find((c) => c.id === id); }
  sequence(id) { return this.config.autosequences.find((s) => s.id === id); }
}

/**
 * Top-level sections in which two normalized configs differ.
 *
 * One pseudo-section: a change to `sensors` or `bangbang` that touches
 * nothing but warn/danger thresholds is reported as `alertBounds` instead.
 * Thresholds are read live everywhere they are used, so retuning an alert is
 * not the kind of change that has to reload every control screen — and it is
 * exactly the change an operator wants to make quickly, mid-test.
 */
function diffSections(before, after) {
  const changed = [];
  let alertBounds = false;
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (canonical(before[key]) === canonical(after[key])) continue;
    if (ALERT_SECTIONS.has(key) &&
        canonical(withoutAlertBounds(key, before[key])) === canonical(withoutAlertBounds(key, after[key]))) {
      alertBounds = true;
    } else {
      changed.push(key);
    }
  }
  if (alertBounds) changed.push('alertBounds');
  return changed;
}

/** The threshold fields an alert is raised from. */
export const ALERT_KEYS = ['warnLow', 'warnHigh', 'dangerLow', 'dangerHigh'];
const ALERT_SECTIONS = new Set(['sensors', 'bangbang']);

/** A section with every alert threshold stripped out, for comparison. */
function withoutAlertBounds(key, value) {
  if (!Array.isArray(value)) return value;
  const strip = (o) => Object.fromEntries(Object.entries(o).filter(([k]) => !ALERT_KEYS.includes(k)));
  if (key === 'sensors') return value.map((s) => (s && typeof s === 'object' ? strip(s) : s));
  return value.map((b) => (b?.boardSensor ? { ...b, boardSensor: strip(b.boardSensor) } : b));
}

/**
 * JSON with object keys sorted, so two configs that differ only in key order
 * compare equal. Arrays keep their order — the order of steps in a sequence,
 * or of valves in a group, is meaningful.
 */
function canonical(value) {
  return JSON.stringify(value, (_key, v) => {
    if (v === null || typeof v !== 'object' || Array.isArray(v)) return v;
    return Object.fromEntries(Object.keys(v).sort().map((k) => [k, v[k]]));
  });
}

function pruneBackups(dir, base, keep) {
  const files = fs.readdirSync(dir).filter((f) => f.startsWith(`${base}.`) && f.endsWith('.json')).sort();
  for (const f of files.slice(0, Math.max(0, files.length - keep))) {
    fs.unlinkSync(path.join(dir, f));
  }
}

/** Fill in optional fields so downstream code never has to guard for undefined. */
function normalizeConfig(c) {
  const cfg = structuredClone(c);

  cfg.meta ??= {};
  cfg.ui ??= {};
  cfg.ui.brand ??= cfg.meta.organization || 'Ground Control';
  cfg.ui.accent ??= '#ff7a1a';
  cfg.ui.defaultTheme ??= 'dark';
  cfg.ui.gridColumns ??= 4;
  cfg.ui.sparklineSeconds ??= 60;
  cfg.ui.confirmDangerousActions ??= true;
  cfg.ui.pages ??= [];
  cfg.ops ??= [...DEFAULT_OPS];

  cfg.telemetry ??= {};
  cfg.telemetry.sampleRateHz ??= 50;
  cfg.telemetry.streamRateHz ??= 20;
  cfg.telemetry.historySeconds ??= 120;

  cfg.safety ??= {};
  cfg.safety.requireArmToActuate ??= true;
  // Whether a config save needs the stand DISARMED. Off: an armed save may
  // touch any section, and every station rebuilds against the new file. On:
  // only autosequences may move while armed, which is what this server used
  // to enforce unconditionally. See the PUT /api/config route.
  cfg.safety.requireDisarmToEditConfig ??= false;
  cfg.safety.autoDisarmAfterSeconds ??= 0;
  // The PIN a browser has to give before the control port serves it anything.
  // Empty runs the port open. Enforced in server/auth.js; the spectator port
  // never sees this section at all.
  cfg.safety.controlPin ??= '';

  // The out-of-bounds PT alert tray. The bounds themselves are each sensor's
  // warn*/danger* fields; these are only the tray's own switches.
  cfg.alerts ??= {};
  cfg.alerts.enabled ??= true;
  cfg.alerts.sound ??= true;
  // Custom valve alerts: "LOX-VENT open longer than 120 s is MAJOR".
  cfg.alerts.valves ??= [];
  for (const r of cfg.alerts.valves) {
    r.level ??= 'minor';
    r.afterSeconds ??= 0;
  }

  cfg.valveGroups ??= [];
  cfg.sensorGroups ??= [];
  cfg.valves ??= [];
  cfg.sensors ??= [];
  cfg.bangbang ??= [];
  cfg.autosequences ??= [];

  cfg.recording ??= {};
  cfg.recording.directory ??= 'data';
  cfg.recording.filenamePattern ??= '{stand}_{date}_{time}_{name}.csv';
  cfg.recording.defaultTestName ??= 'test';
  cfg.recording.rateHz ??= 50;
  cfg.recording.includeValveStates ??= true;
  cfg.recording.includeSetpoints ??= true;
  cfg.recording.derived ??= [];
  cfg.recording.flushIntervalMs ??= 500;

  cfg.pid ??= { width: 1600, height: 900, fluids: {}, components: [], pipes: [] };
  cfg.pid.components ??= [];
  cfg.pid.pipes ??= [];
  cfg.pid.fluids ??= {};

  for (const v of cfg.valves) {
    v.type ??= 'solenoid';
    v.group ??= 'aux';
    v.normallyOpen ??= false;
    v.requiresArm ??= true;
    v.momentary ??= false;
    v.momentaryMs ??= 1000;
    v.openLabel ??= 'OPEN';
    v.closedLabel ??= 'CLOSED';
    v.safeState ??= v.normallyOpen ? 'open' : 'closed';
    v.abortState ??= v.safeState;
    v.abbrev ??= v.name || v.id;
  }

  for (const s of cfg.sensors) {
    s.kind ??= 'other';
    // Grouping drives the Data page layout and the P&ID instrument colour.
    // Falling back to `kind` means a config that never heard of sensorGroups
    // still groups the way it always did — pressure, temperature, force.
    s.group ??= s.kind;
    s.units ??= '';
    s.decimals ??= 1;
    s.min ??= 0;
    s.max ??= 100;
    s.calibration ??= { slope: 1, offset: 0 };
    s.calibration.slope ??= 1;
    s.calibration.offset ??= 0;
    s.abbrev ??= s.name || s.id;
  }

  for (const b of cfg.bangbang) {
    b.enabled ??= false;
    b.deadband ??= 10;
    b.setpointMin ??= 0;
    b.setpointMax ??= 1000;
    b.setpointStep ??= 5;
    b.deadbandMin ??= 1;
    b.deadbandMax ??= 100;
    b.requiresArm ??= true;
    b.maxOpenSeconds ??= 0;
    // Duty-cycle limits, both disregarded when 0. maxOpenMs is the board's
    // max_open_ms; minIntervalMs is its wait_ms.
    b.maxOpenMs ??= 0;
    b.minIntervalMs ??= 0;
    // Auto-vent defaults OFF even when a trigger is configured. Venting a
    // tank is not a thing to start doing because a field was left unset.
    b.ventAuto ??= false;
    b.abbrev ??= b.name || b.id;
    // Normalised so nothing downstream has to care about case. The board's
    // commands take uppercase; its heartbeat reports lowercase.
    if (typeof b.side === 'string') b.side = b.side.toUpperCase();

    // The board's OWN transducer, described the way a sensor is so the Data
    // page can show it beside the DAQ channels instead of leaving it visible
    // only on the bang-bang card. It is deliberately NOT a `sensors` entry:
    // there is no DAQ channel behind it, its zero lives in the board's EEPROM,
    // and nothing that tares a DAQ channel may ever reach it.
    //
    // Defaults come from the DAQ channel this controller compares against --
    // same tank, same fluid, same scale -- so a boardSensor need only give an
    // id and a name.
    if (b.boardSensor?.id) {
      const bs = b.boardSensor;
      const daq = cfg.sensors.find((x) => x.id === b.sensor);
      bs.name ??= `${b.abbrev} board PT`;
      bs.abbrev ??= bs.id;
      bs.kind ??= 'pressure';
      bs.group ??= daq?.group ?? 'misc';
      bs.units ??= daq?.units ?? 'psi';
      bs.decimals ??= daq?.decimals ?? 1;
      bs.min ??= daq?.min ?? 0;
      bs.max ??= daq?.max ?? 1000;
      if (bs.warnHigh === undefined && daq?.warnHigh !== undefined) bs.warnHigh = daq.warnHigh;
      if (bs.dangerHigh === undefined && daq?.dangerHigh !== undefined) bs.dangerHigh = daq.dangerHigh;
    }
  }

  for (const s of cfg.autosequences) {
    s.steps ??= [];
    s.abortConditions ??= [];
    s.requiresArm ??= true;
    s.confirm ??= true;
    s.style ??= 'normal';
    s.hidden ??= false;
    s.abbrev ??= s.name || s.id;
    s.steps.sort((a, b) => (a.t ?? 0) - (b.t ?? 0));
    s.duration = s.steps.length ? Math.max(...s.steps.map((x) => x.t ?? 0)) : 0;
  }

  return cfg;
}

/**
 * Settings that no longer do anything, called out rather than dropped.
 *
 * Recording is an operator decision now, so a config that still asks a sequence
 * to open or close a file gets nothing — and the failure mode is a test that
 * quietly was not recorded. A warning at startup costs one line and is the only
 * chance anyone has to notice before the run.
 *
 * Loud, not fatal: refusing to boot at the pad over a dead key would be worse
 * than the key.
 */
function warnRetiredKeys(raw) {
  const retired = ['autoStartOnSequence', 'autoStopSecondsAfterSequence']
    .filter((k) => raw?.recording?.[k] !== undefined);
  if (!retired.length) return;
  console.warn(
    `[config] recording.${retired.join(' and recording.')} ` +
    `${retired.length > 1 ? 'are' : 'is'} no longer supported and will be ignored — ` +
    'sequences cannot start or stop log files. Use Start New Log File in the header.'
  );
}

export function validateConfig(c) {
  const errors = [];
  const err = (m) => errors.push(m);

  if (!c || typeof c !== 'object') return ['config is not an object'];
  if (!Array.isArray(c.valves)) err('valves must be an array');
  if (!Array.isArray(c.sensors)) err('sensors must be an array');
  if (errors.length) return errors;

  const valveIds = new Set();
  const usedChannels = new Map();
  for (const [i, v] of c.valves.entries()) {
    const where = `valves[${i}]`;
    if (!v.id) { err(`${where}: missing id`); continue; }
    if (valveIds.has(v.id)) err(`${where}: duplicate valve id "${v.id}"`);
    valveIds.add(v.id);
    if (!/^[A-Za-z0-9_\-]+$/.test(v.id)) err(`${where}: id "${v.id}" must be alphanumeric/dash/underscore`);
    if (v.type && !VALID_VALVE_TYPES.includes(v.type)) {
      err(`${where}: type "${v.type}" not one of ${VALID_VALVE_TYPES.join(', ')}`);
    }
    if (!Number.isInteger(v.channel) || v.channel < 0) err(`${where} (${v.id}): channel must be a non-negative integer`);
    else if (usedChannels.has(v.channel)) err(`${where} (${v.id}): channel ${v.channel} already used by ${usedChannels.get(v.channel)}`);
    else usedChannels.set(v.channel, v.id);
    for (const k of ['safeState', 'abortState']) {
      if (v[k] && !VALID_STATES.includes(v[k])) err(`${where} (${v.id}): ${k} must be "open" or "closed"`);
    }
    // The Overview's tag colour: the same values the Data page's line colours take.
    if (v.color != null && !cleanColor(v.color)) {
      err(`${where} (${v.id}): color must be #rrggbb or a preset (series-2..series-6)`);
    }
  }

  const groupIds = new Set();
  for (const [i, g] of (c.sensorGroups || []).entries()) {
    if (!g.id) { err(`sensorGroups[${i}]: missing id`); continue; }
    if (groupIds.has(g.id)) err(`sensorGroups[${i}]: duplicate group id "${g.id}"`);
    groupIds.add(g.id);
    if (g.color && !/^#[0-9a-fA-F]{6}$/.test(g.color)) {
      err(`sensorGroups[${i}] (${g.id}): color must be a #rrggbb hex string`);
    }
  }

  const sensorIds = new Set();
  const usedSensorChannels = new Map();
  for (const [i, s] of c.sensors.entries()) {
    const where = `sensors[${i}]`;
    if (!s.id) { err(`${where}: missing id`); continue; }
    if (sensorIds.has(s.id)) err(`${where}: duplicate sensor id "${s.id}"`);
    sensorIds.add(s.id);
    if (s.kind && !VALID_SENSOR_KINDS.includes(s.kind)) {
      err(`${where} (${s.id}): kind "${s.kind}" not one of ${VALID_SENSOR_KINDS.join(', ')}`);
    }
    if (!Number.isInteger(s.channel) || s.channel < 0) err(`${where} (${s.id}): channel must be a non-negative integer`);
    else if (usedSensorChannels.has(s.channel)) err(`${where} (${s.id}): channel ${s.channel} already used by ${usedSensorChannels.get(s.channel)}`);
    else usedSensorChannels.set(s.channel, s.id);
    if (s.min != null && s.max != null && Number(s.min) >= Number(s.max)) err(`${where} (${s.id}): min must be < max`);
    checkAlertBounds(s, `${where} (${s.id})`, err);
  }

  // The software GN2 bang-bang loop (gn2-press.js). One per stand, and only
  // where the stand has GN2 BANG-BANG PRESS to drive.
  if (c.gn2Press != null) {
    const g = c.gn2Press;
    const where = 'gn2Press';
    if (!valveIds.has(g.valve)) err(`${where}: valve "${g.valve}" is not a defined valve`);
    if (g.isolationValve != null && !valveIds.has(g.isolationValve)) {
      err(`${where}: isolationValve "${g.isolationValve}" is not a defined valve`);
    }
    const pt = (c.sensors || []).find((s) => s.id === g.sensor);
    if (!pt) err(`${where}: sensor "${g.sensor}" is not a defined sensor`);
    else if ((pt.kind ?? 'pressure') !== 'pressure') err(`${where}: sensor "${g.sensor}" is not a pressure transducer`);
    for (const k of ['setpoint', 'deadband', 'overpressure']) {
      if (!Number.isFinite(g[k])) err(`${where}: ${k} must be a number`);
    }
    if (Number.isFinite(g.deadband) && g.deadband <= 0) err(`${where}: deadband must be > 0`);
    if ([g.setpoint, g.deadband, g.overpressure].every(Number.isFinite) && g.overpressure <= g.setpoint + g.deadband) {
      err(`${where}: overpressure (${g.overpressure}) must be above setpoint + deadband (${g.setpoint + g.deadband})`);
    }
    if ((c.bangbang || []).some((b) => b.valve === g.valve || b.ventValve === g.valve)) {
      err(`${where}: ${g.valve} is also a board bang-bang valve — two loops cannot drive one solenoid`);
    }
  }

  const usedSides = new Map();
  const usedBoardTags = new Map();
  for (const [i, b] of (c.bangbang || []).entries()) {
    const where = `bangbang[${i}]`;
    if (!b.id) { err(`${where}: missing id`); continue; }
    // The board has exactly three bang-bang buses. A controller with no side
    // cannot be pushed to it at all, and two controllers on one side would
    // fight over the same setpoint — the board keeps one config per side.
    const side = String(b.side || '').toUpperCase();
    if (!BB_SIDES.includes(side)) {
      err(`${where} (${b.id}): side must be "L" (LOX), "F" (Fuel) or "G" (GN2) — the board bus this controller runs on`);
    } else if (usedSides.has(side)) {
      err(`${where} (${b.id}): board side ${side} is already used by ${usedSides.get(side)} — the board holds one config per side`);
    } else {
      usedSides.set(side, b.id);
      if (Number(b.setpointMax) > BB_MAX_PSI[side]) {
        err(`${where} (${b.id}): setpointMax ${b.setpointMax} is above the ${BB_MAX_PSI[side]} psi the board accepts on side ${side}`);
      }
    }
    if (!sensorIds.has(b.sensor)) err(`${where} (${b.id}): sensor "${b.sensor}" is not a defined sensor`);
    if (!valveIds.has(b.valve)) err(`${where} (${b.id}): valve "${b.valve}" is not a defined valve`);
    if (b.ventValve != null && !valveIds.has(b.ventValve)) {
      err(`${where} (${b.id}): ventValve "${b.ventValve}" is not a defined valve`);
    }
    if (b.indicateValves !== undefined) {
      if (!Array.isArray(b.indicateValves)) err(`${where} (${b.id}): indicateValves must be a list of valve ids`);
      else for (const id of b.indicateValves) {
        if (!valveIds.has(id)) err(`${where} (${b.id}): indicateValves "${id}" is not a defined valve`);
      }
    }
    if (b.boardSensor) checkAlertBounds(b.boardSensor, `${where} (${b.id}) boardSensor`, err);
    if (typeof b.setpoint !== 'number') err(`${where} (${b.id}): setpoint must be a number`);
    if (b.deadband != null && Number(b.deadband) <= 0) err(`${where} (${b.id}): deadband must be > 0`);
    if (b.ventTrigger != null && (!Number.isFinite(Number(b.ventTrigger)) || Number(b.ventTrigger) < 0)) {
      err(`${where} (${b.id}): ventTrigger must be a number >= 0`);
    }
    if (b.ventAuto && b.ventTrigger == null) {
      err(`${where} (${b.id}): ventAuto needs a ventTrigger pressure to vent at`);
    }
    // The board's own transducer is a SEPARATE instrument from the DAQ channel
    // this controller compares against, and it goes on the Data page under its
    // own tag. Letting it borrow an existing tag would put two different
    // sensors behind one label on a screen whose whole job is telling channels
    // apart.
    if (b.boardSensor != null) {
      const tag = b.boardSensor.id;
      if (!tag) {
        err(`${where} (${b.id}): boardSensor needs an id — the tag its readings appear under`);
      } else if (sensorIds.has(tag)) {
        err(`${where} (${b.id}): boardSensor id "${tag}" is already a DAQ sensor — ` +
            `the board's transducer is a different instrument and needs its own tag`);
      } else if (usedBoardTags.has(tag)) {
        err(`${where} (${b.id}): boardSensor id "${tag}" is already used by ${usedBoardTags.get(tag)}`);
      } else {
        usedBoardTags.set(tag, b.id);
      }
    }
    for (const k of ['maxOpenMs', 'minIntervalMs']) {
      if (b[k] != null && (!Number.isFinite(Number(b[k])) || Number(b[k]) < 0)) {
        err(`${where} (${b.id}): ${k} must be a number >= 0 (0 disables it)`);
      }
    }
    // A pulse longer than the hard trip can never fire: the trip would cut in
    // first, disabling the controller instead of limiting the pulse.
    if (Number(b.maxOpenMs) > 0 && Number(b.maxOpenSeconds) > 0 &&
        Number(b.maxOpenMs) >= Number(b.maxOpenSeconds) * 1000) {
      err(`${where} (${b.id}): maxOpenMs (${b.maxOpenMs}) must be less than ` +
          `maxOpenSeconds (${b.maxOpenSeconds}s = ${b.maxOpenSeconds * 1000}ms), ` +
          `or the leak trip fires before the pulse limit`);
    }
  }

  const seqIds = new Set();
  for (const [i, s] of (c.autosequences || []).entries()) {
    const where = `autosequences[${i}]`;
    if (!s.id) { err(`${where}: missing id`); continue; }
    if (seqIds.has(s.id)) err(`${where}: duplicate sequence id "${s.id}"`);
    if (s.usePandaAutosequencer !== undefined && typeof s.usePandaAutosequencer !== 'boolean') {
      err(`${where}: usePandaAutosequencer must be a boolean`);
    }
    if (s.keybind !== undefined) {
      const problem = keyProblem(s.keybind, c.autosequences.slice(0, i));
      if (problem) err(`${where}: keybind ${problem}`);
    }
    seqIds.add(s.id);
    for (const [j, step] of (s.steps || []).entries()) {
      const sw = `${where}.steps[${j}]`;
      if (typeof step.t !== 'number' || step.t < 0) err(`${sw}: t must be a number >= 0`);
      switch (step.action) {
        case 'valve':
          if (!valveIds.has(step.target)) err(`${sw}: target "${step.target}" is not a defined valve`);
          if (!VALID_STATES.includes(step.state)) err(`${sw}: state must be "open" or "closed"`);
          if (step.gate !== undefined) {
            if (s.usePandaAutosequencer) err(`${sw}: gated valve steps cannot run on the Panda autosequencer`);
            if (!step.gate || typeof step.gate !== 'object') err(`${sw}: gate must be an object`);
            else for (const problem of gateProblems(step.gate, s, c)) err(`${sw}: gate ${problem}`);
          }
          break;
        case 'bangbang':
          if (step.target !== '*' && !(c.bangbang || []).some((b) => b.id === step.target)) {
            err(`${sw}: target "${step.target}" is not a defined bang-bang controller`);
          }
          break;
        case 'log': case 'safeAll': case 'abortStates': case 'abort': case 'end':
          break;
        case 'gate':
          if (s.usePandaAutosequencer) err(`${sw}: gate checks cannot run on the Panda autosequencer`);
          for (const problem of gateProblems(step, s, c)) err(`${sw}: gate ${problem}`);
          break;
        default:
          err(`${sw}: unknown action "${step.action}"`);
      }
    }
    for (const [j, cond] of (s.abortConditions || []).entries()) {
      const cw = `${where}.abortConditions[${j}]`;
      if (!sensorIds.has(cond.sensor)) err(`${cw}: sensor "${cond.sensor}" is not a defined sensor`);
      if (!['>', '<', '>=', '<='].includes(cond.op)) err(`${cw}: op must be one of > < >= <=`);
      if (typeof cond.value !== 'number') err(`${cw}: value must be a number`);
    }
  }

  if (c.safety?.abortSequenceId && !seqIds.has(c.safety.abortSequenceId)) {
    err(`safety.abortSequenceId "${c.safety.abortSequenceId}" is not a defined autosequence`);
  }
  if (c.safety?.controlPin !== undefined
      && (typeof c.safety.controlPin !== 'string' || !/^(\d{4,12})?$/.test(c.safety.controlPin))) {
    err('safety.controlPin must be a string of 4–12 digits, or "" to run the control port without a PIN');
  }

  for (const [i, p] of (c.pid?.pipes || []).entries()) {
    if (!Array.isArray(p.points) || p.points.length < 2) err(`pid.pipes[${i}]: needs at least 2 points`);
    for (const vid of p.flowWhen || []) {
      if (!valveIds.has(vid)) err(`pid.pipes[${i}]: flowWhen references unknown valve "${vid}"`);
    }
    for (const vid of p.flowAny || []) {
      if (!valveIds.has(vid)) err(`pid.pipes[${i}]: flowAny references unknown valve "${vid}"`);
    }
    if (p.pressureSensor != null && !sensorIds.has(p.pressureSensor)) {
      err(`pid.pipes[${i}]: pressureSensor "${p.pressureSensor}" is not a defined sensor`);
    }
  }

  const controllerIds = new Set((c.bangbang || []).map((b) => b.id));
  for (const [i, comp] of (c.pid?.components || []).entries()) {
    if (comp.levelSensor && !sensorIds.has(comp.levelSensor)) {
      err(`pid.components[${i}]: levelSensor "${comp.levelSensor}" is not a defined sensor`);
    }
    const lvl = comp.level;
    if (!lvl) continue;
    const where = `pid.components[${i}] (${comp.id})`;
    if (!sensorIds.has(lvl.bottomSensor)) {
      err(`${where}: level.bottomSensor "${lvl.bottomSensor}" is not a defined sensor`);
    }
    // Exactly one ullage source: a DAQ channel, or the bang-bang board's own
    // transducer. Two would leave the reading depending on which the client
    // happened to prefer.
    const tops = [lvl.topSensor, lvl.topController].filter((v) => v != null).length;
    if (tops !== 1) {
      err(`${where}: level needs exactly one of topSensor or topController`);
    }
    if (lvl.topSensor != null && !sensorIds.has(lvl.topSensor)) {
      err(`${where}: level.topSensor "${lvl.topSensor}" is not a defined sensor`);
    }
    if (lvl.topController != null && !controllerIds.has(lvl.topController)) {
      err(`${where}: level.topController "${lvl.topController}" is not a defined bang-bang controller`);
    }
    if (!Number.isFinite(Number(lvl.density)) || Number(lvl.density) <= 0) {
      err(`${where}: level.density must be a positive number (lb/ft^3)`);
    }
  }

  const heightIn = c.ui?.tankLevel?.heightIn;
  if (heightIn != null && (!Number.isFinite(Number(heightIn)) || Number(heightIn) <= 0)) {
    err('ui.tankLevel.heightIn must be a positive number of inches');
  }

  // Leak-check presets. The sensor is not checked against the config: the
  // Overview hides a preset whose PT is gone rather than blocking the save.
  const leakChecks = c.ui?.leakChecks;
  if (leakChecks != null && !Array.isArray(leakChecks)) err('ui.leakChecks must be an array');
  for (const [i, p] of (Array.isArray(leakChecks) ? leakChecks : []).entries()) {
    const where = `ui.leakChecks[${i}]`;
    if (!p || typeof p !== 'object') { err(`${where}: must be an object`); continue; }
    if (typeof p.label !== 'string' || !p.label.trim()) err(`${where}: label must be non-empty text`);
    if (typeof p.sensor !== 'string' || !p.sensor) err(`${where}: sensor must be a sensor id`);
    if (p.name != null && typeof p.name !== 'string') err(`${where}: name must be text`);
  }

  // Custom valve alerts. A rule naming a valve that does not exist, or a state
  // the tray does not know, would never fire — which reads as a working alert
  // right up until it matters.
  const valveRules = c.alerts?.valves;
  if (valveRules != null && !Array.isArray(valveRules)) err('alerts.valves must be an array');
  for (const [i, r] of (Array.isArray(valveRules) ? valveRules : []).entries()) {
    const where = `alerts.valves[${i}]`;
    if (!r || typeof r !== 'object') { err(`${where}: must be an object`); continue; }
    if (!valveIds.has(r.valve)) err(`${where}: valve "${r.valve}" is not a defined valve`);
    if (!VALVE_ALERT_STATES.includes(r.state)) err(`${where}: state must be one of ${VALVE_ALERT_STATES.join(', ')}`);
    if (r.afterSeconds != null && (typeof r.afterSeconds !== 'number' || !Number.isFinite(r.afterSeconds) || r.afterSeconds < 0)) {
      err(`${where}: afterSeconds must be a number of seconds >= 0`);
    }
    if (r.level != null && r.level !== 'minor' && r.level !== 'major') err(`${where}: level must be "minor" or "major"`);
    if (r.message != null && typeof r.message !== 'string') err(`${where}: message must be text`);
  }

  errors.push(...opsProblems(c.ops));

  return errors;
}

/** What a valve alert rule can watch for: flow state, or bang-bang ownership. */
const VALVE_ALERT_STATES = ['open', 'closed', 'bb'];

/**
 * Alert thresholds must be numbers (or absent) and nest the right way round:
 * major low <= minor low < minor high <= major high. A minor bound outside
 * its major one would raise the major alert first and the minor one never,
 * which reads as a working alert right up until it matters.
 */
function checkAlertBounds(s, where, err) {
  const b = {};
  for (const k of ALERT_KEYS) {
    if (s[k] == null) continue;
    if (typeof s[k] !== 'number' || !Number.isFinite(s[k])) { err(`${where}: ${k} must be a number or null`); continue; }
    b[k] = s[k];
  }
  const pairs = [
    ['dangerLow', 'warnLow', '<='], ['warnHigh', 'dangerHigh', '<='],
    ['warnLow', 'warnHigh', '<'], ['dangerLow', 'dangerHigh', '<'],
    ['warnLow', 'dangerHigh', '<'], ['dangerLow', 'warnHigh', '<'],
  ];
  for (const [lo, hi, op] of pairs) {
    if (b[lo] === undefined || b[hi] === undefined) continue;
    if (op === '<=' ? b[lo] > b[hi] : b[lo] >= b[hi]) err(`${where}: ${lo} (${b[lo]}) must be ${op} ${hi} (${b[hi]})`);
  }
}
