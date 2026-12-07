/**
 * launch.js — builds the RemoteStandController for `--driver=crio-sim` and
 * `--driver=crio`, so server/index.js stays a switch and not a sub-program.
 *
 *   crio-sim   serve the JS physics over a local socket (plant-server.js),
 *              start the real Python controller against it, connect to it.
 *   crio       connect to a controller that is already running, at
 *              --crio-host / --crio-port (default 7400).
 *
 * crio-sim gives the controller a black-box directory and no state directory;
 * crio passes nothing, because a real cRIO is configured where it runs.
 *
 * Both take --crio-node (the node id the controller must report; default
 * "gse") and, for a controller that wants one, --crio-token or GC_CRIO_TOKEN.
 *
 * `crio` also takes `--hardware-config=<file with a crio section>` (see
 * config/hardware-crio.example.json): its wiring goes to the controller in the
 * bundle (`wiring`, PROTOCOL 6), and the Config > Channels tab edits it.
 *
 * The StandScript files are read from scripts/<stand name lowercased>/ (program-store.js);
 * `--scripts=<dir>` or `meta.scriptsDir` in the stand config names another folder.
 *
 * Phase 1 has one node, taken from the command line. A `nodes` list in the
 * stand config is the next step; RemoteStandController already takes a list.
 */
import path from 'node:path';

import { PlantServer } from './plant-server.js';
import { RemoteStandController } from './remote-stand.js';
import { startLocalController } from './local-controller.js';
import { ProgramStore, scriptsDirFor } from './program-store.js';

/**
 * @returns {Promise<{ stand: RemoteStandController, close: () => Promise<void>, kill: () => void }>}
 */
export async function createCrioStand({ driverName, configStore, args, root, hardwareStore = null, onEvent = () => {} }) {
  const node = String(args['crio-node'] ?? 'gse');
  const token = args['crio-token'] ?? process.env.GC_CRIO_TOKEN;
  const cfg = configStore.get();

  let plant = null;
  let local = null;
  let spec;

  if (driverName === 'crio-sim') {
    plant = new PlantServer({
      config: cfg,
      simModel: cfg.meta?.simModel,
      onEvent: (message, level) => onEvent(`plant: ${message}`, level),
    });
    const plantPort = await plant.start();
    try {
      local = await startLocalController({
        root,
        node,
        scanHz: Number(args['crio-scan-hz'] ?? 100),
        // One telemetry frame per recorder/loop tick, so a CSV row is a frame.
        telemetryHz: cfg.telemetry.sampleRateHz,
        plant: `127.0.0.1:${plantPort}`,
        standName: cfg.meta?.standName,
        token,
        // The black box lives with the recordings, so what a test left behind
        // is found where its CSV is. No state dir (see local-controller.js).
        logDir: path.resolve(root, cfg.recording?.directory ?? 'data', 'crio-blackbox'),
        onLine: (line) => console.log(`[controller] ${line}`),
      });
    } catch (err) {
      await plant.close();
      throw err;
    }
    spec = { id: node, kind: 'crio', host: local.host, port: local.port, token };
  } else {
    const host = args['crio-host'];
    if (!host || host === true) {
      throw new Error('--driver=crio needs --crio-host=<address of the cRIO> (and --crio-port, default 7400)');
    }
    spec = { id: node, kind: 'crio', host, port: Number(args['crio-port'] ?? 7400), token };
  }

  const scriptsDir = scriptsDirFor({
    root, standName: cfg.meta?.standName, override: (args.scripts && args.scripts !== true ? args.scripts : null) ?? cfg.meta?.scriptsDir,
  });
  const programStore = new ProgramStore(scriptsDir);
  // --driver=crio sends the controller its wiring in the bundle; crio-sim has
  // no wiring (the plant is the wiring) and sends none.
  const wiring = driverName === 'crio' && hardwareStore?.kind === 'crio' ? () => hardwareStore.crio : null;
  const stand = new RemoteStandController(configStore, [spec], root, { driverName, programStore, root, wiring });

  return {
    stand,
    async close() {
      await local?.stop();
      await plant?.close();
    },
    // Last resort, from a process 'exit' handler: synchronous, no waiting.
    kill() { local?.kill(); },
  };
}
