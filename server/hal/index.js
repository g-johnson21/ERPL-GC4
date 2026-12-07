/**
 * hal/index.js — driver factory.
 *
 * To add a driver for your own hardware (LabJack, NI DAQ, Raspberry Pi GPIO,
 * Modbus PLC...), implement this interface and register it below:
 *
 *   async init(config)          -> void        one-time setup
 *   setValve(valveCfg, state)   -> void        state is 'open' | 'closed'
 *   safeAll()                   -> void        optional, drive outputs safe
 *   read()                      -> {id: value} engineering units, keyed by sensor id
 *   get status()                -> {name, connected, detail}
 *   async close()               -> void
 */
import fs from 'node:fs';
import path from 'node:path';

import { SimulatorDriver } from './simulator.js';
import { MoeSimulatorDriver } from './sim-moe.js';
import { UdpDriver } from './udp.js';
import { SerialDriver } from './serial.js';
import { NiDaqDriver } from './nidaq.js';
import { PandaDriver } from './panda.js';
import { CompositeDriver } from './composite.js';

const DRIVERS = {
  simulator: SimulatorDriver,
  udp: UdpDriver,
  serial: SerialDriver,
  nidaq: NiDaqDriver,
  panda: PandaDriver,
};

/**
 * Physics models for the simulator, keyed by the stand config's
 * `meta.simModel`. A config that names none gets Draco's, which is what every
 * config before this key existed was written against.
 */
const SIM_MODELS = {
  draco: SimulatorDriver,
  moe: MoeSimulatorDriver,
};

export function createDriver(name, options = {}) {
  if (name === 'stand') return createStandDriver(options);
  if (name === 'simulator') {
    const model = String(options.simModel || 'draco').toLowerCase();
    const Model = SIM_MODELS[model];
    if (!Model) {
      throw new Error(
        `Unknown simulator model "${options.simModel}" (meta.simModel). ` +
        `Available: ${Object.keys(SIM_MODELS).join(', ')}`
      );
    }
    return new Model(options);
  }

  const Driver = DRIVERS[name];
  if (!Driver) {
    throw new Error(
      `Unknown driver "${name}". Available: ${driverNames().join(', ')}`
    );
  }
  return new Driver(options);
}

/**
 * The real stand: NI cDAQ for instrumentation, PANDA board for actuation.
 *
 * Wiring details (chassis name, card slots, serial port, and the channel maps
 * that tie hardware channels to sensor ids) live in `config/hardware.json`,
 * deliberately separate from `config/stand.json`, so the wiring does not churn
 * when someone retimes a sequence. The Config page's Channels tab edits it
 * while the stand is disarmed and rebuilds this driver from the result, which
 * is why `options.hardware` may hand over the parsed file directly.
 */
export function createStandDriver(options = {}) {
  const hw = options.hardware ?? loadHardwareConfig(options.hardwareConfig, options.root);
  checkHardwareStand(hw, options.standName, options.hardwareConfig);

  const daq = new NiDaqDriver({ ...hw.nidaq, onEvent: options.onEvent });
  const panda = new PandaDriver({
    ...hw.panda,
    // A CLI --port-name overrides the file, for swapping a board at the pad.
    port: options.pandaPort || hw.panda?.port,
    onEvent: options.onEvent,
    onRaw: options.onRaw,
  });

  return new CompositeDriver({
    devices: [
      { key: 'nidaq', driver: daq, required: hw.nidaq?.required !== false, actuates: false },
      { key: 'panda', driver: panda, required: hw.panda?.required !== false, actuates: true },
    ],
    valveDevice: hw.valveDevice || {},
    onEvent: options.onEvent,
  });
}

function loadHardwareConfig(explicitPath, root) {
  const file = explicitPath
    ? path.resolve(root || process.cwd(), explicitPath)
    : path.resolve(root || process.cwd(), 'config/hardware.json');
  if (!fs.existsSync(file)) {
    throw new Error(
      `The "stand" driver needs a hardware config.\n` +
      `  Expected: ${file}\n` +
      `  Copy config/hardware.example.json and edit it for your wiring.`
    );
  }
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    throw new Error(`Invalid hardware config ${file}: ${err.message}`);
  }
}

/**
 * Refuse to drive one stand with another stand's wiring.
 *
 * The repo carries more than one stand now, and the wiring file is chosen
 * separately from the stand config -- so `--config=config/moe.json` with the
 * default config/hardware.json would command MOE's valves on Draco's DC
 * channels and read Draco's PTs into MOE's gauges. A wiring file that says
 * which stand it belongs to (`"stand"`) is checked against the config's
 * `meta.standName`; one that does not say is trusted, as before.
 */
export function checkHardwareStand(hw, standName, explicitPath) {
  if (!hw?.stand || !standName) return;
  if (String(hw.stand).toLowerCase() === String(standName).toLowerCase()) return;
  const file = explicitPath || 'config/hardware.json';
  throw new Error(
    `Hardware wiring ${file} is for "${hw.stand}", but the stand config is "${standName}".\n` +
    `  Pass the matching wiring file with --hardware-config=... ` +
    `(MOE: config/hardware-moe.json, Draco: config/hardware.json).`
  );
}

export function driverNames() {
  // "stand" is composed rather than registered, but it is still selectable.
  return [...Object.keys(DRIVERS), 'stand'];
}
