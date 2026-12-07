#!/usr/bin/env node
/**
 * ERPL Ground Control 4 — local webserver ground control software.
 *
 *   node server/index.js                      simulator (default), port 8080
 *   node server/index.js --driver=udp --host=192.168.1.50
 *   node server/index.js --driver=serial --port-name=COM4 --baud=921600
 *   node server/index.js --driver=crio-sim    real Python controller on this laptop, simulated plant
 *   node server/index.js --driver=crio --crio-host=192.168.1.20 [--crio-port=7400]
 *   node server/index.js --port=8080 --config=config/stand.json
 *   node server/index.js --allow-remote-control  allow network operator stations
 *   node server/index.js --spectator-port=9090   read-only view elsewhere
 *   node server/index.js --no-spectator          control port only
 *   node server/index.js --pin=2468              control-port PIN, overriding safety.controlPin
 *
 * Zero npm dependencies — Node built-ins only, so it runs at the pad on a
 * laptop with no internet. Telemetry is pushed to browsers over Server-Sent
 * Events; commands go back over plain POST.
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

import { ConfigStore, validateConfig } from './config-store.js';
import { HardwareStore, resolveHardwarePath } from './hardware-store.js';
import { valveWiringChanged, inventory } from '../public/js/wiring-model.js';
import { crioInventory } from '../public/js/crio-wiring-model.js';
import { checkHardwareStand } from './hal/index.js';
import { TapHub } from './tools/tap-hub.js';
import { WebTap } from './tools/web-tap.js';
import { OpsTracker } from './ops.js';
import { createDriver, driverNames } from './hal/index.js';
import { StandController } from './state.js';
import { createCrioStand } from './crio/launch.js';
import { validLogName } from './crio/remote-stand.js';
import { createSpectatorServer } from './spectator.js';
import { createAccessGate, safeNext, validPin, LOGIN_PAGE } from './auth.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT, 'public');

const args = parseArgs(process.argv.slice(2));
const PORT = Number(args.port ?? process.env.GC_PORT ?? 8080);
const BIND = args.bind ?? process.env.GC_BIND ?? '0.0.0.0';
// A network bind setting alone must never expose control: opt in each launch.
const ALLOW_REMOTE_CONTROL = args['allow-remote-control'] === true || args['allow-remote-control'] === 'true';
const CONTROL_BIND = ALLOW_REMOTE_CONTROL ? BIND : '127.0.0.1';
const CONFIG_PATH = path.resolve(ROOT, args.config ?? 'config/stand.json');
const DRIVER_NAME = args.driver ?? process.env.GC_DRIVER ?? 'simulator';
/** The cRIO drivers have no HAL driver: the stand itself is remote (server/crio/). */
const CRIO_DRIVER = DRIVER_NAME === 'crio' || DRIVER_NAME === 'crio-sim';

/**
 * The read-only viewing port — see spectator.js.
 *
 * On by default, one above the control port, because the address only gets
 * shared if it is printed in the banner every time. It remains network-facing
 * even when control is local-only; `--no-spectator` (or `--spectator-port=0`)
 * turns it off.
 */
const SPECTATOR_PORT = args['no-spectator'] || args.spectator === 'false'
  ? 0
  : Number(args['spectator-port'] ?? process.env.GC_SPECTATOR_PORT ?? PORT + 1);

/**
 * Config sections a browser can take WITHOUT rebuilding itself.
 *
 * `autosequences` is re-rendered from the `config` event in place; `$schema`
 * is editor metadata with no runtime meaning. Every other section decides what
 * some control already on screen means — which valve id a button commands,
 * what a calibrated reading is in engineering units, where a P&ID symbol sits
 * — and a page builds that DOM from config exactly once, at boot. So a save
 * that moves anything else has to reach the stations as a reload.
 *
 * `alertBounds` is not a real key: config-store reports it in place of
 * `sensors` (or `bangbang`) when the only thing that moved there was a
 * warn/danger threshold. Those are read live — by the server's sensor status
 * and by the alert tray — so retuning an alert mid-test must not reload every
 * control screen. `alerts` holds the tray's own switches and is read live too.
 *
 * This is a DISPLAY fact, not a permission: see `safety.requireDisarmToEditConfig`
 * for whether such a save is allowed while armed at all.
 */
const IN_PLACE_SECTIONS = new Set(['autosequences', '$schema', 'alertBounds', 'alerts', 'ops']);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.csv': 'text/csv; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
};

// ------------------------------------------------------------------ boot ----

let configStore;
try {
  configStore = new ConfigStore(CONFIG_PATH);
} catch (err) {
  console.error(`\n  CONFIG ERROR\n  ${err.message}\n`);
  process.exit(1);
}

let standRef = null;
function emitDriverEvent(message, level = 'error') {
  if (standRef) standRef.log(level, message, 'driver');
  else console.error(`[driver] ${message}`);
}

/**
 * --panda-tap opens a second terminal printing the raw PANDA serial traffic.
 *
 * Started BEFORE the driver, so the window is already attached when the board
 * sends its boot banner — the first few lines after a reset are usually the
 * ones worth seeing, and a tap that attaches late misses exactly those.
 */
let tapHub = null;
if (args['panda-tap']) {
  // Only two drivers own a serial link to the board. On any other the flag
  // would open a window that stays empty forever, which reads as "the board
  // is silent" rather than "you asked the wrong driver for this".
  if (DRIVER_NAME !== 'stand' && DRIVER_NAME !== 'panda') {
    console.error(
      `
  --panda-tap needs a driver with a PANDA serial link.
` +
      `  Got --driver=${DRIVER_NAME}; use --driver=stand (or --driver=panda).
`
    );
    process.exit(1);
  }
  tapHub = new TapHub();
  const tapPort = await tapHub.start();
  tapHub.openViewer();
  console.error(`[tap] raw PANDA serial on 127.0.0.1:${tapPort}`);
}

/**
 * The same tap, in the browser (the Overview page): fed from onRaw whether or
 * not --panda-tap was given, off until an operator turns it on, and sent to
 * operator stations only. Only the drivers that own a PANDA serial link have
 * anything to show.
 */
const webTap = new WebTap({ send: (batch) => broadcast('tap', batch, { operatorsOnly: true }) });
const TAP_AVAILABLE = DRIVER_NAME === 'stand' || DRIVER_NAME === 'panda';

/**
 * The wiring file the Channels tab edits. On the real stand it is the file the
 * driver is built from; on any other driver it is this stand's wiring, edited
 * ahead of the day it is driven (and found by `stand`, so the MOE simulator
 * does not open Draco's).
 */
let hardwareStore;
/**
 * `crio`: the file's `crio` section is the wiring, the Channels tab edits it and
 * it goes to the controller in the bundle. Anything else is the cDAQ + PANDA
 * wiring, exactly as before.
 */
const HARDWARE_KIND = DRIVER_NAME === 'crio' ? 'crio' : 'legacy';
try {
  const found = resolveHardwarePath({
    root: ROOT,
    explicit: args['hardware-config'] ?? (DRIVER_NAME === 'stand' ? 'config/hardware.json' : undefined),
    standName: configStore.get().meta?.standName,
    section: HARDWARE_KIND === 'crio' ? 'crio' : undefined,
  });
  hardwareStore = new HardwareStore(found, { kind: HARDWARE_KIND });
  if (HARDWARE_KIND === 'crio') {
    const explicit = args['hardware-config'];
    if (explicit && explicit !== true && !found) {
      throw new Error(`--hardware-config ${explicit} does not exist. Copy config/hardware-crio.example.json and fill it in.`);
    }
    if (found && !hardwareStore.crio) {
      throw new Error(`${path.relative(ROOT, found)} has no "crio" section. Copy config/hardware-crio.example.json and fill it in.`);
    }
    // The same refusal the stand driver makes: one stand's wiring never drives another.
    if (found) checkHardwareStand(hardwareStore.hardware, configStore.get().meta?.standName, args['hardware-config']);
    if (!found) {
      console.warn('[hardware] --driver=crio has no wiring file (--hardware-config=config/hardware-crio.json): '
        + 'the bundle carries no wiring, and the controller keeps whatever wiring it already has.');
    }
  }
} catch (err) {
  if (HARDWARE_KIND === 'crio') {
    console.error(`
  DRIVER ERROR
  ${err.message}
`);
    process.exit(1);
  }
  console.error(`[hardware] wiring file unreadable, Channels tab will not edit wiring: ${err.message}`);
  hardwareStore = new HardwareStore(null);
}
/** Only the composite stand driver is built from the wiring file, so only it rebuilds on a save. */
const WIRING_LIVE = DRIVER_NAME === 'stand';

let driver;
let driverOptions;
let crio = null;
try {
  driverOptions = {
    host: args.host,
    port: args['driver-port'],
    listenPort: args['listen-port'],
    port_: undefined,
    // simulator: which stand's physics to run
    simModel: configStore.get().meta?.simModel,
    // serial
    ...(DRIVER_NAME === 'serial' ? { port: args['port-name'] ?? args.com, baud: args.baud } : {}),
    // stand (nidaq + panda)
    root: ROOT,
    hardwareConfig: args['hardware-config'],
    standName: configStore.get().meta?.standName,
    pandaPort: args['port-name'] ?? args.com,
    // Driver-level faults reach the operator through the same event log as
    // everything else, rather than only the server console. A device can fault
    // while StandController is still being constructed, so this resolves the
    // controller lazily instead of closing over a binding that may not exist.
    onEvent: (message, level) => emitDriverEvent(message, level),
    onRaw: (direction, bytes) => { tapHub?.write(direction, bytes); webTap.write(direction, bytes); },
  };
  if (CRIO_DRIVER) {
    crio = await createCrioStand({
      driverName: DRIVER_NAME, configStore, args, root: ROOT, hardwareStore,
      onEvent: (message, level) => emitDriverEvent(message, level),
    });
  } else {
    driver = createDriver(DRIVER_NAME, driverOptions);
  }
} catch (err) {
  console.error(`\n  DRIVER ERROR\n  ${err.message}\n  Available drivers: ${[...driverNames(), 'crio', 'crio-sim'].join(', ')}\n`);
  process.exit(1);
}
// Backstop for a hard exit that skips shutdown(): never leave the child running.
process.on('exit', () => crio?.kill());

const stand = crio ? crio.stand : new StandController(configStore, driver, ROOT);
standRef = stand;

// The OP rail (Overview page). Carried in every snapshot of either stand kind
// by wrapping its snapshot() here rather than teaching both controllers about
// it: the stand's own emits call this.snapshot(), so they pick it up too.
const ops = new OpsTracker({ configStore, log: (level, message, source) => stand.log(level, message, source) });
const standSnapshot = stand.snapshot.bind(stand);
stand.snapshot = () => ({
  ...standSnapshot(),
  ops: ops.snapshot(),
  tap: { available: TAP_AVAILABLE, enabled: webTap.enabled },
});

/**
 * The PIN on the control port — see auth.js.
 *
 * From the command line or the environment first, so a team that does not
 * want the PIN in a tracked file has somewhere else to put it; otherwise
 * `safety.controlPin`, which the Config page edits and a hot reload picks
 * up. The spectator listener is never behind it.
 */
const PIN_OVERRIDE = args.pin ?? process.env.GC_PIN;
if (PIN_OVERRIDE !== undefined && !validPin(String(PIN_OVERRIDE))) {
  console.error('\n  --pin / GC_PIN must be 4–12 digits (or empty to run without a PIN)\n');
  process.exit(1);
}
const access = createAccessGate({
  pin: PIN_OVERRIDE ?? configStore.get().safety.controlPin,
  log: (level, message) => stand.log(level, message, 'access'),
});

try {
  await stand.start();
} catch (err) {
  console.error(`\n  DRIVER STARTUP FAILED\n  ${err.message}\n`);
  await crio?.close();
  process.exit(1);
}

// ------------------------------------------------------------- SSE clients ----

const clients = new Set();

stand.on('telemetry', (snap) => broadcast('state', snap));
stand.on('event', (entry) => broadcast('log', entry));
// `changed` rides along so a browser knows whether it can take the new config
// in place or has to rebuild against it — see IN_PLACE_SECTIONS.
stand.on('config-reload', (cfg, changed) => broadcast('config', {
  configVersion: cfg.meta.configVersion,
  changed: changed || [],
  inPlace: (changed || []).every((k) => IN_PLACE_SECTIONS.has(k)),
}));
// A PIN edited on the Config page takes effect at the next login. A flag on
// the command line stays in charge for as long as the process runs.
stand.on('config-reload', (cfg) => {
  if (PIN_OVERRIDE !== undefined) return;
  try { access.setPin(cfg.safety.controlPin); }
  catch (err) { stand.log('warn', `Control PIN not changed: ${err.message}`, 'access'); }
});

/**
 * Attach one browser to the telemetry broadcast.
 *
 * Shared with the spectator server rather than reimplemented there: the whole
 * value of a viewing screen is that it shows the same numbers at the same
 * instant as the operator's, and two copies of this would eventually drift.
 */
function openStream(req, res, { operator = false } = {}) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write('retry: 1000\n\n');
  res.write(`event: state\ndata: ${JSON.stringify(stand.snapshot())}\n\n`);
  // Only the control port says so (spectator.js calls this without options),
  // so anything operator-only fails closed on a viewing screen.
  res.operator = operator;
  clients.add(res);
  req.on('close', () => clients.delete(res));
}

function broadcast(event, data, { operatorsOnly = false } = {}) {
  if (!clients.size) return;
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of clients) {
    if (operatorsOnly && !res.operator) continue;
    if (!res.write(payload)) {
      // Backpressure: a stalled browser must never stall the control loop.
      res.stalled = (res.stalled || 0) + 1;
      if (res.stalled > 200) { try { res.end(); } catch {} clients.delete(res); }
    } else {
      res.stalled = 0;
    }
  }
}

setInterval(() => {
  for (const res of clients) { try { res.write(': ping\n\n'); } catch {} }
}, 15000).unref();

// ----------------------------------------------------------------- server ----

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = decodeURIComponent(url.pathname);

  try {
    // The PIN gate, ahead of routing. A page request without a session goes
    // to the login page and comes back here afterwards; an API request gets
    // a 401 the client turns into the same trip. Nothing below this line is
    // reached without a session while a PIN is set.
    if (access.enabled && !access.isPublic(req.method.toUpperCase(), pathname) && !access.authenticate(req)) {
      if (pathname.startsWith('/api/')) {
        return sendJson(res, 401, { ok: false, error: 'PIN required', login: LOGIN_PAGE });
      }
      const next = encodeURIComponent(safeNext(pathname + url.search));
      res.writeHead(302, { Location: `${LOGIN_PAGE}?next=${next}`, 'Cache-Control': 'no-store' });
      return res.end();
    }

    if (pathname.startsWith('/api/')) {
      await handleApi(req, res, pathname, url);
    } else {
      serveStatic(res, pathname);
    }
  } catch (err) {
    console.error('[http]', err);
    if (!res.headersSent) sendJson(res, 500, { ok: false, error: err.message });
  }
});

/**
 * The read-only view, on its own listener.
 *
 * Started before the banner so the banner can tell the truth about whether it
 * came up, and never fatal: a port collision costs the crowd their screen, not
 * the operator their stand.
 */
let spectatorServer = null;
let spectatorReady = false;
if (SPECTATOR_PORT > 0) {
  spectatorServer = createSpectatorServer({ stand, publicDir: PUBLIC_DIR, openStream, mime: MIME });
  spectatorReady = await new Promise((resolve) => {
    spectatorServer.once('error', (err) => {
      const why = err.code === 'EADDRINUSE'
        ? `port ${SPECTATOR_PORT} is already in use — try --spectator-port=<n>`
        : err.message;
      console.error(`\n  [spectator] read-only view unavailable: ${why}`);
      resolve(false);
    });
    spectatorServer.listen(SPECTATOR_PORT, BIND, () => resolve(true));
  });
  if (!spectatorReady) spectatorServer = null;
  // Whatever goes wrong on this listener afterwards is logged, not thrown. An
  // unhandled 'error' here reaches the uncaughtException handler, which safes
  // the stand — the viewing screen must never be able to end a test.
  else spectatorServer.on('error', (err) => console.error(`  [spectator] ${err.message}`));
}

server.listen(PORT, CONTROL_BIND, () => {
  const ips = localAddresses().filter((ip) => BIND === '0.0.0.0' || BIND === '::' || BIND === ip);
  const banner = [
    '',
    `  ${configStore.get().ui.brand}  —  ${configStore.get().meta.standName}`,
    `  ${'-'.repeat(58)}`,
    `  Local      http://localhost:${PORT}`,
    ...(ALLOW_REMOTE_CONTROL
      ? ips.map((ip) => `  Network    http://${ip}:${PORT}`)
      : ['  Control    local-only (use --allow-remote-control for network access)']),
    // Listed apart from the control URLs, and labelled, so the address that
    // gets texted to whoever is watching is not the one with the valves on it.
    ...(spectatorReady
      ? [
          `  ${'-'.repeat(58)}`,
          '  Spectator  read-only Data page — safe to share',
          `             http://localhost:${SPECTATOR_PORT}`,
          ...ips.map((ip) => `             http://${ip}:${SPECTATOR_PORT}`),
          `  ${'-'.repeat(58)}`,
        ]
      : []),
    `  Driver     ${stand.driver.status.name}  (${stand.driver.status.detail})`,
    // The PIN itself is never printed: the banner is what gets read over a
    // shoulder, which is the whole reason there is a PIN.
    access.enabled
      ? `  Access     control port asks for a PIN (${PIN_OVERRIDE !== undefined ? '--pin / GC_PIN' : 'safety.controlPin'})`
      : '  Access     NO PIN — anyone who can reach the control port can command the stand',
    `  Config     ${path.relative(ROOT, CONFIG_PATH)}`,
    `  Recording  ${path.join(configStore.get().recording.directory)}/`,
    '',
    '  Ctrl+C to shut down (all actuators are driven safe on exit).',
    '',
  ].join('\n');
  console.log(banner);
});

// -------------------------------------------------------------------- API ----

async function handleApi(req, res, pathname, url) {
  const method = req.method.toUpperCase();
  const route = `${method} ${pathname}`;

  // --- streaming ---
  if (route === 'GET /api/stream') return openStream(req, res, { operator: true });

  // --- access ---
  // What the login page needs: whether there is a PIN, whether this browser
  // already has a session, and the branding to draw itself with. Nothing
  // about the stand: this route answers before a PIN has been given.
  if (route === 'GET /api/auth') {
    const cfg = stand.config;
    return sendJson(res, 200, {
      required: access.enabled,
      authenticated: !access.enabled || Boolean(access.authenticate(req)),
      brand: cfg.ui.brand,
      standName: cfg.meta.standName,
      logo: cfg.ui.logo,
      standLogo: cfg.meta.standLogo,
      accent: cfg.ui.accent,
      defaultTheme: cfg.ui.defaultTheme,
    });
  }

  // --- read-only ---
  // Where a spectator can be pointed: the read-only port on each LAN address.
  // Control-port only; the spectator listener has no use for its own address.
  if (route === 'GET /api/viewer') {
    return sendJson(res, 200, {
      enabled: spectatorReady,
      port: SPECTATOR_PORT,
      addresses: spectatorReady
        ? localAddresses().filter((ip) => BIND === '0.0.0.0' || BIND === '::' || BIND === ip)
        : [],
    });
  }

  if (route === 'GET /api/config') return sendJson(res, 200, stand.config);
  if (route === 'GET /api/hardware') {
    return sendJson(res, 200, {
      available: hardwareStore.available,
      file: hardwareStore.path ? path.relative(ROOT, hardwareStore.path).split(path.sep).join('/') : null,
      live: WIRING_LIVE,
      // 'crio': the Channels tab edits the file's crio section (public/js/crio-channel-editor.js).
      kind: hardwareStore.kind,
      hardware: hardwareStore.hardware,
      inventory: hardwareStore.kind === 'crio' ? crioInventory(hardwareStore.hardware) : inventory(hardwareStore.hardware),
    });
  }
  if (route === 'GET /api/state') return sendJson(res, 200, stand.snapshot());

  // The StandScript files, the newest check of them and the sync state. cRIO
  // drivers only; elsewhere it says so, and the Config page hides the tab.
  // Control port only, like everything that reads or writes the program: the
  // spectator listener has no route to it.
  if (route === 'GET /api/scripts') {
    if (!stand.scriptsStatus) return sendJson(res, 200, { available: false, capable: false, files: [], check: null, sync: [] });
    if (!stand.lastCheck && stand.program) await stand.recheck();
    return sendJson(res, 200, stand.scriptsStatus());
  }
  if (route === 'GET /api/history') return sendJson(res, 200, stand.historySnapshot());
  if (route === 'GET /api/events') {
    const since = Number(url.searchParams.get('since') || 0);
    return sendJson(res, 200, stand.events.filter((e) => e.seq > since));
  }
  if (route === 'GET /api/record/list') return sendJson(res, 200, stand.recorder.list());

  if (method === 'GET' && pathname.startsWith('/api/record/download/')) {
    const name = pathname.slice('/api/record/download/'.length);
    const file = stand.recorder.resolveFile(name);
    if (!file) return sendJson(res, 404, { ok: false, error: 'File not found' });
    res.writeHead(200, {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="${path.basename(file)}"`,
    });
    return fs.createReadStream(file).pipe(res);
  }

  // The controller's own recording (cRIO drivers): listed per node, and
  // streamed from the node a chunk at a time. Read-only, and on this port only:
  // the spectator listener has no route to it.
  if (route === 'GET /api/crio/logs') {
    return sendJson(res, 200, stand.listLogs ? await stand.listLogs() : { nodes: [] });
  }
  if (method === 'GET' && pathname.startsWith('/api/crio/logs/download/')) {
    const [node, name, ...extra] = pathname.slice('/api/crio/logs/download/'.length).split('/');
    if (!stand.streamLog || !node || !validLogName(name) || extra.length) {
      return sendJson(res, 404, { ok: false, error: 'File not found' });
    }
    const chunks = stand.streamLog(node, name);
    let first;
    try { first = await chunks.next(); }
    catch (err) { return sendJson(res, err.status || 502, { ok: false, error: err.message }); }
    res.writeHead(200, {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="${name}"`,
    });
    let closed = false;
    res.on('close', () => { closed = true; });
    try {
      for (let c = first; !c.done && !closed; c = await chunks.next()) {
        if (!res.write(c.value)) await new Promise((resolve) => { res.once('drain', resolve); res.once('close', resolve); });
      }
    } catch (err) {
      // Headers are out: all that can be said is to cut the transfer short,
      // so the browser shows a failed download rather than a short good file.
      console.error(`[crio] log download of ${node}/${name} failed: ${err.message}`);
      return res.destroy();
    }
    return res.end();
  }

  // --- mutating ---
  if (method !== 'POST' && method !== 'PUT') {
    return sendJson(res, 404, { ok: false, error: `No route for ${route}` });
  }

  const body = await readJsonBody(req);
  const who = body.operator || 'operator';

  // One script file: PUT /api/scripts/<name>.py  { source }. The same save
  // rules as a config save (refused while a sequence runs; the old text is
  // backed up), and the answer carries the check and what became of the sync.
  if (method === 'PUT' && pathname.startsWith('/api/scripts/')) {
    if (!stand.saveScript) return sendJson(res, 409, { ok: false, error: 'Scripts run on the cRIO drivers only' });
    const result = await stand.saveScript(pathname.slice('/api/scripts/'.length), body.source, who);
    return sendJson(res, result.ok ? 200 : 409, result);
  }

  switch (route) {
    case 'POST /api/login': {
      if (!access.enabled) return sendJson(res, 200, { ok: true, required: false });
      const result = access.login(body.pin, req.socket.remoteAddress);
      if (!result.ok) return sendJson(res, 401, { ok: false, error: result.error, retryAfterMs: result.retryAfterMs });
      res.setHeader('Set-Cookie', access.cookie(result.token));
      return sendJson(res, 200, { ok: true });
    }

    case 'POST /api/logout': {
      access.logout(access.tokenOf(req));
      res.setHeader('Set-Cookie', access.clearCookie());
      return sendJson(res, 200, { ok: true });
    }

    case 'POST /api/arm':
      return sendJson(res, 200, withState(await stand.setArmed(body.armed, who)));

    case 'POST /api/abort':
      return sendJson(res, 200, withState(await stand.abort(body.reason || 'Operator abort')));

    case 'POST /api/abort/clear':
      return sendJson(res, 200, withState(await stand.clearAbort(who)));

    // The OP rail. Every station sees the same list and the same current OP.
    //   { index }  the OP now in progress (-1: none)
    case 'POST /api/ops/current': {
      const result = ops.setCurrent(body.index, who);
      return sendJson(res, result.ok ? 200 : 409, withState(result));
    }
    //   { ops: ['OP10', ...], current? }  the whole list, saved to stand.json
    case 'POST /api/ops': {
      const result = ops.setList(body.ops, body.current, who);
      return sendJson(res, result.ok ? 200 : 409, withState(result));
    }

    // The raw PANDA tap on the Overview page: { enabled }
    case 'POST /api/tap': {
      const enabled = Boolean(body.enabled);
      if (enabled && !TAP_AVAILABLE) return sendJson(res, 409, withState({ ok: false, error: 'No PANDA serial link on this driver' }));
      if (enabled !== webTap.enabled) stand.log('info', `PANDA tap ${enabled ? 'on' : 'off'} (Overview)`, who);
      webTap.setEnabled(enabled);
      return sendJson(res, 200, withState({ ok: true, enabled }));
    }

    case 'POST /api/alerts/mute':
      return sendJson(res, 200, withState(stand.setAlertsMuted(body.muted, who)));

    case 'POST /api/valve': {
      // Awaited: a remote stand answers after a round trip to its node.
      const result = await (body.toggle
        ? stand.toggleValve(body.id, { source: who })
        : stand.commandValve(body.id, body.state, { source: who }));
      return sendJson(res, result.ok ? 200 : 409, withState(result));
    }

    case 'POST /api/safe-all':
      await stand.safeAll(who);
      return sendJson(res, 200, withState({ ok: true }));

    // Zero instrumentation against its current reading:
    //   { sensors: ['PT1','PT4'] } | { kind: 'pressure' }  [, clear: true ]
    case 'POST /api/tare': {
      const result = await stand.tare(body, who);
      return sendJson(res, result.ok ? 200 : 409, withState(result));
    }

    // Zero the DIFFERENCE behind a P&ID tank level, leaving both of the
    // transducers behind it reporting exactly what they did before:
    //   { tanks: ['TK-LOX'] } | {}  [, clear: true ]
    case 'POST /api/tank-level/tare': {
      const result = await stand.tareTankLevels(body, who);
      return sendJson(res, result.ok ? 200 : 409, withState(result));
    }

    case 'POST /api/controller': {
      const result = await stand.bangbang.set(body.id, body, who);
      return sendJson(res, result.ok ? 200 : 409, withState(result));
    }

    // COPV Press Tool: one setpoint step on the GN2 bang-bang controller,
    // ended by the server on target or timeout.
    //   { target: psi, timeoutMs } | { stop: true } | { vent: true }
    case 'POST /api/press-step': {
      const result = await (body.vent
        ? stand.pressStep.vent(who)
        : body.stop
          ? stand.pressStep.stop(body.reason || 'stopped by operator', who)
          : stand.pressStep.start({ target: body.target, timeoutMs: body.timeoutMs }, who));
      return sendJson(res, result.ok ? 200 : 409, withState(result));
    }

    // The software GN2 bang-bang loop (MOE COPV fill):
    //   { sensor, setpoint, deadband, maxOpenMs, minIntervalMs, overpressure, enabled }, any subset
    case 'POST /api/gn2-press': {
      const result = await stand.gn2Press.set(body, who);
      return sendJson(res, result.ok ? 200 : 409, withState(result));
    }

    // Draco GOX purge controller (PB6 on the Dragon TC):
    //   { enable: true, openAt, closeAt, maxOpenMs } | { enable: false } | { openAt, closeAt, maxOpenMs }
    case 'POST /api/gox-purge': {
      const result = await stand.goxPurge.set(body, who);
      return sendJson(res, result.ok ? 200 : 409, withState(result));
    }

    case 'POST /api/sequence/panda/config': {
      const result = await stand.sequencer.sendToPanda(body.id, who);
      return sendJson(res, result.ok ? 200 : 409, { ...result, state: stand.snapshot() });
    }
    case 'POST /api/sequence/start': {
      const result = await stand.sequencer.start(body.id, who);
      return sendJson(res, result.ok ? 200 : 409, withState(result));
    }

    // Answer a hold point: SHIFT-gated in the browser like starting a sequence.
    //   { token }  the token the telemetry showed for THIS hold; a stale one is refused
    case 'POST /api/sequence/proceed': {
      if (!stand.sequencer.proceed) return sendJson(res, 409, withState({ ok: false, error: 'Hold points run on the cRIO drivers only' }));
      const result = await stand.sequencer.proceed({ token: body.token }, who);
      return sendJson(res, result.ok ? 200 : 409, withState(result));
    }

    // Check the scripts (the controller's checker; the local copy when no controller is up).
    //   {} the files on disk | { files: { 'a.py': text } } unsaved text from the editor
    case 'POST /api/scripts/check': {
      if (!stand.checkScripts) return sendJson(res, 409, { ok: false, error: 'Scripts run on the cRIO drivers only' });
      const files = body.files && typeof body.files === 'object' ? body.files : undefined;
      const result = await stand.checkScripts({ files });
      return sendJson(res, 200, { ok: true, ...result });
    }

    // A script parameter, within its declared limits, at any time: { name, value }
    case 'POST /api/params': {
      if (!stand.setParam) return sendJson(res, 409, withState({ ok: false, error: 'Parameters belong to scripts, which run on the cRIO drivers only' }));
      const result = await stand.setParam(body.name, body.value, who);
      return sendJson(res, result.ok ? 200 : 409, withState(result));
    }

    // A script rule on or off (disarmed only, the controller decides): { name, enabled }
    case 'POST /api/rules/enable': {
      if (!stand.ruleEnable) return sendJson(res, 409, withState({ ok: false, error: 'Rules belong to scripts, which run on the cRIO drivers only' }));
      const result = await stand.ruleEnable(body.name, body.enabled, who);
      return sendJson(res, result.ok ? 200 : 409, withState(result));
    }

    case 'POST /api/sequence/stop': {
      const result = await stand.sequencer.stop(body.reason || 'Stopped by operator', who);
      return sendJson(res, result.ok ? 200 : 409, withState(result));
    }

    case 'POST /api/record/start': {
      const result = stand.recorder.start(body.name, who);
      return sendJson(res, result.ok ? 200 : 409, withState(result));
    }

    case 'POST /api/record/stop': {
      const result = stand.recorder.stop(body.reason || 'stopped by operator', who);
      return sendJson(res, result.ok ? 200 : 409, withState(result));
    }

    // Simulator only: hand valves and regulators nobody can reach from a
    // real stand. 409 on any other driver, so a client cannot mistake the
    // absence of a control for a control that took.
    //   { id: 'B2', state: 'open' } | { id: 'B2', toggle: true } | { id: 'R1', psi: 180 }
    case 'POST /api/sim/valve':
    case 'POST /api/sim/regulator': {
      const result = await stand.simCommand(body, who);
      return sendJson(res, result.ok ? 200 : 409, withState(result));
    }

    case 'POST /api/config/validate': {
      const draft = body.config ?? body;
      const errors = validateConfig(draft);
      if (!errors.length && hardwareStore.available) {
        errors.push(...hardwareStore.validate(body.hardware ?? hardwareStore.hardware, draft));
      }
      // What a save of this draft would move, so the Config page can say
      // truthfully whether it applies live or reloads every station.
      const changed = errors.length ? [] : configStore.changedSections(draft);
      return sendJson(res, 200, {
        ok: errors.length === 0,
        errors,
        changed,
        inPlace: changed.every((k) => IN_PLACE_SECTIONS.has(k)),
        // Whether a save would move channels: refused while armed, and it
        // leaves every actuator in its safe state.
        rewire: errors.length === 0 && (
          valveWiringChanged(stand.config, draft)
          || (hardwareStore.available && body.hardware != null && hardwareStore.differs(body.hardware))),
      });
    }

    case 'PUT /api/config': {
      const next = body.config ?? body;

      // A RUNNING SEQUENCE STILL REFUSES, and that gate is not configurable.
      // The sequencer is mid-timeline against the config it started on: it
      // holds valve ids and step times that are being executed right now, and
      // swapping the file underneath it would have the back half of a
      // countdown run against a stand the front half did not describe. Arming
      // is a state an operator sits in; a sequence is a thing in motion.
      if (stand.sequencer.running) {
        return sendJson(res, 409, { ok: false, errors: ['Cannot change config while a sequence is running'] });
      }

      const changed = stand.armed ? configStore.changedSections(next) : [];

      // Editing while ARMED is allowed by default. Retiming a countdown,
      // retuning a trip, fixing a mislabelled valve between attempts is
      // ordinary test-day work, and making an operator disarm to do it costs
      // more than it buys -- a disarm/rearm cycle mid-test has its own risks.
      //
      // Set `safety.requireDisarmToEditConfig` to put the old interlock back:
      // then only autosequences may move while armed, on the argument that
      // channels, calibrations, interlocks and the P&ID describe the hardware
      // and swapping them under a live stand moves the meaning of every
      // command already on screen.
      if (stand.armed && stand.config.safety.requireDisarmToEditConfig) {
        const locked = changed.filter((k) => !IN_PLACE_SECTIONS.has(k));
        if (locked.length) {
          return sendJson(res, 409, {
            ok: false,
            errors: [
              `DISARM the stand to change ${locked.join(', ')} — ` +
              `safety.requireDisarmToEditConfig allows only autosequences while armed`,
            ],
          });
        }
      }

      // Wiring: which channel each instrument and coil is on. Unlike every
      // other section this is refused while ARMED regardless of policy -- a
      // rewire closes and reopens the hardware and leaves every actuator in
      // its safe state, which is not something to do under a live stand.
      const hwNext = hardwareStore.available ? (body.hardware ?? hardwareStore.hardware) : null;
      const hwChanged = Boolean(hwNext) && hardwareStore.differs(hwNext);
      const valvesRewired = valveWiringChanged(stand.config, next);
      if (hwChanged || valvesRewired) {
        const blocked = stand.armed
          ? 'DISARM the stand to change channel wiring'
          : stand.bangbang.ownedValves().size
            ? 'Disable bang-bang control before changing channel wiring'
            : null;
        if (blocked) return sendJson(res, 409, { ok: false, errors: [blocked] });
      }
      if (hwNext) {
        const errors = [...validateConfig(next), ...hardwareStore.validate(hwNext, next)];
        if (errors.length) return sendJson(res, 400, { ok: false, errors });
      }

      // Safe on the OLD channels first: a valve left open on the channel it is
      // leaving would otherwise stay energized with nothing on screen for it.
      if (hwChanged || valvesRewired) stand.safeAll(who);

      const hwPrev = hardwareStore.hardware;
      if (hwChanged) {
        try {
          hardwareStore.save(hwNext);
        } catch (err) {
          return sendJson(res, 500, { ok: false, errors: [`Could not write ${hardwareStore.path}: ${err.message}`] });
        }
      }

      const result = configStore.save(next);
      if (!result.ok) {
        if (hwChanged) hardwareStore.save(hwPrev);
        return sendJson(res, 400, result);
      }

      if (hwChanged && WIRING_LIVE) {
        try {
          await stand.replaceDriver(createDriver('stand', { ...driverOptions, hardware: hwNext }), who);
        } catch (err) {
          stand.log('error', `Hardware would not start on the new wiring: ${err.message} — restoring the previous wiring`, who);
          hardwareStore.save(hwPrev);
          try {
            await stand.replaceDriver(createDriver('stand', { ...driverOptions, hardware: hwPrev }), who);
          } catch (err2) {
            stand.log('error', `Previous wiring would not start either: ${err2.message} — restart the server`, who);
          }
          return sendJson(res, 500, {
            ok: false,
            errors: [`The hardware would not start on the new wiring (${err.message}). The previous wiring file was restored; the rest of the configuration was saved.`],
          });
        }
      } else if (hwChanged || valvesRewired) {
        stand.log('command', `Channel wiring changed${hwChanged ? ` (${path.basename(hardwareStore.path)})` : ''}`, who);
        stand.safeAll(who);
      }
      // The controller takes its wiring in the bundle, so a changed wiring file is
      // a changed bundle: sent now, on the same rules (the controller refuses it
      // while armed). A save that also changed stand.json has already synced.
      if (hwChanged && hardwareStore.kind === 'crio' && stand.wiringChanged) {
        try { await stand.wiringChanged(); } catch (err) { stand.log('error', `Wiring sync: ${err.message}`, who); }
      }
      result.rewired = hwChanged || valvesRewired;
      // A save that moved only the wiring file changes nothing in stand.json,
      // so the reload above told every station "no changes". Their current
      // sense labels and every reading just moved; rebuild them.
      if (hwChanged && !(result.changed || []).length) {
        result.changed = ['wiring'];
        stand.emit('config-reload', stand.config, result.changed);
      }

      // An armed structural save is worth a line of its own in the log and the
      // CSV. It is the moment the numbers on every screen changed meaning, and
      // a trace read back months later has to show where that happened.
      if (result.ok && stand.armed) {
        const structural = (result.changed || []).filter((k) => !IN_PLACE_SECTIONS.has(k));
        if (structural.length) {
          stand.log('warn',
            `*** CONFIG CHANGED WHILE ARMED *** ${structural.join(', ')} — every station is reloading`,
            who);
        }
      }
      // On a cRIO driver the save also goes to the controller, which may take
      // it, refuse it, or hold it until the stand is disarmed or idle. Say which:
      // "saved" is not "applied", and the Config page must not claim the second.
      if (result.ok && stand.settleSync) result.controller = await stand.settleSync();
      return sendJson(res, result.ok ? 200 : 400, result);
    }

    case 'POST /api/config/reload': {
      try {
        configStore.reload();
        return sendJson(res, 200, { ok: true });
      } catch (err) {
        return sendJson(res, 400, { ok: false, errors: [err.message] });
      }
    }

    default:
      return sendJson(res, 404, { ok: false, error: `No route for ${route}` });
  }
}

/** Attach a fresh snapshot so the UI updates instantly, without waiting a frame. */
function withState(result) {
  return { ...result, state: stand.snapshot() };
}

// ----------------------------------------------------------------- static ----

function serveStatic(res, pathname) {
  let rel = pathname === '/' ? '/index.html' : pathname;
  const target = path.join(PUBLIC_DIR, path.normalize(rel).replace(/^(\.\.[/\\])+/, ''));

  if (!target.startsWith(PUBLIC_DIR)) return sendText(res, 403, 'Forbidden');

  let stat;
  try {
    stat = fs.statSync(target);
  } catch {
    return sendText(res, 404, `Not found: ${pathname}`);
  }
  if (stat.isDirectory()) return sendText(res, 404, `Not found: ${pathname}`);

  const ext = path.extname(target).toLowerCase();
  // Markup, styles and scripts must never be stale — an operator can't be
  // looking at an old control page. Images are content-addressed by name and
  // safe to hold briefly.
  const isAsset = ['.png', '.svg', '.ico', '.woff2', '.jpg', '.jpeg'].includes(ext);

  res.writeHead(200, {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Content-Length': stat.size,
    'Cache-Control': isAsset ? 'public, max-age=300' : 'no-store, must-revalidate',
  });
  fs.createReadStream(target).pipe(res);
}

// ------------------------------------------------------------------ utils ----

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

function sendText(res, status, text) {
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end(text);
}

function readJsonBody(req, limit = 8 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('Request body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch (err) { reject(new Error(`Invalid JSON body: ${err.message}`)); }
    });
    req.on('error', reject);
  });
}

function parseArgs(argv) {
  const out = {};
  for (const arg of argv) {
    const m = /^--([^=]+)(?:=(.*))?$/.exec(arg);
    if (m) out[m[1]] = m[2] === undefined ? true : m[2];
  }
  return out;
}

function localAddresses() {
  const list = [];
  for (const ifaces of Object.values(os.networkInterfaces())) {
    for (const i of ifaces || []) {
      if (i.family === 'IPv4' && !i.internal) list.push(i.address);
    }
  }
  return list;
}

// --------------------------------------------------------------- shutdown ----

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\n  ${signal} received — safing actuators and shutting down...`);
  for (const res of clients) { try { res.end(); } catch {} }
  server.close();
  spectatorServer?.close();
  try { await stand.shutdown(); } catch (err) { console.error('  shutdown error:', err.message); }
  // After the stand has said SAFE ALL to the controller: stop the child and the plant.
  try { await crio?.close(); } catch (err) { console.error('  controller stop error:', err.message); }
  console.log('  Stopped.\n');
  process.exit(0);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('uncaughtException', (err) => {
  console.error('\n  UNCAUGHT EXCEPTION — safing stand\n', err);
  shutdown('uncaughtException');
});
