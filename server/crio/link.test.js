/**
 * Tests for the controller link client.
 *
 *   node --test server/crio/link.test.js
 *
 * A scripted fake controller (a plain TCP server) stands in for the Python
 * one, so each rule in PROTOCOL.md is exercised from the controller's side:
 * what it receives, and what happens when it says the wrong thing or nothing.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { once } from 'node:events';

import { CrioLink, RequestError } from './link.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function until(cond, ms = 2000, step = 5) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (cond()) return true;
    await sleep(step);
  }
  return cond();
}

/** A controller that answers hello as `node` and records everything it is sent. */
async function fakeController(t, { node = 'gse', proto = 1, replyHello = true, onMessage } = {}) {
  const fake = { sockets: [], received: [], connections: 0 };
  fake.server = net.createServer((sock) => {
    fake.connections++;
    fake.sockets.push(sock);
    sock.setEncoding('utf8');
    let buf = '';
    sock.on('data', (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const msg = JSON.parse(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
        fake.received.push(msg);
        if (msg.op === 'hello' && replyHello) {
          fake.send(sock, { re: msg.id, ok: true, result: { proto, controller: 'test', stand: 'T', node, caps: ['valves'] } });
        } else if (onMessage) {
          onMessage(msg, sock, fake);
        }
      }
    });
    sock.on('error', () => {});
  });
  fake.send = (sock, obj) => { if (!sock.destroyed) sock.write(JSON.stringify(obj) + '\n'); };
  fake.hbs = () => fake.received.filter((m) => m.op === 'hb').length;
  fake.dropAll = () => { for (const s of fake.sockets) s.destroy(); fake.sockets = []; };
  fake.server.listen(0, '127.0.0.1');
  await once(fake.server, 'listening');
  fake.port = fake.server.address().port;
  t.after(() => { fake.dropAll(); fake.server.close(); });
  return fake;
}

function makeLink(t, fake, extra = {}) {
  const link = new CrioLink({
    node: 'gse', host: '127.0.0.1', port: fake.port,
    hbHz: 50, deafMs: 150, requestTimeoutMs: 150, helloTimeoutMs: 200, reconnectMinMs: 20, reconnectMaxMs: 80,
    ...extra,
  });
  link.on('error', () => {});
  t.after(() => link.close());
  return link;
}

test('connects, says hello with proto and role, and becomes ready', async (t) => {
  const fake = await fakeController(t);
  const link = makeLink(t, fake, { token: 'abc' });
  const ready = once(link, 'ready');
  link.start();
  const [hello] = await ready;
  assert.equal(hello.node, 'gse');
  assert.deepEqual(hello.caps, ['valves']);
  assert.equal(link.ready, true);
  const sent = fake.received[0];
  assert.equal(sent.op, 'hello');
  assert.deepEqual(sent.args, { proto: 1, role: 'commander', client: 'gc4', token: 'abc' });
});

test('a request is matched to its reply by id, and the reply is handed back whole', async (t) => {
  const fake = await fakeController(t, {
    onMessage: (m, sock, f) => {
      if (m.op === 'valve.set') f.send(sock, { re: m.id, ok: false, error: 'SV-1 requires the stand to be ARMED' });
      if (m.op === 'safe_all') f.send(sock, { re: m.id, ok: true, state: { armed: false } });
    },
  });
  const link = makeLink(t, fake);
  link.start();
  await once(link, 'ready');
  // Two in flight at once; replies must not be crossed.
  const [a, b] = await Promise.all([
    link.request('valve.set', { valve: 'SV-1', state: 'open' }, { src: 'operator@x' }),
    link.request('safe_all'),
  ]);
  assert.equal(a.ok, false);
  assert.match(a.error, /ARMED/);
  assert.equal(b.ok, true);
  assert.deepEqual(b.state, { armed: false });
  const req = fake.received.find((m) => m.op === 'valve.set');
  assert.equal(req.src, 'operator@x');
  assert.deepEqual(req.args, { valve: 'SV-1', state: 'open' });
});

test('telemetry, log, state and other events are emitted', async (t) => {
  const fake = await fakeController(t);
  const link = makeLink(t, fake);
  const seen = [];
  link.on('telemetry', (f) => seen.push(['telemetry', f.seq]));
  link.on('log', (e) => seen.push(['log', e.message]));
  link.on('state', (f) => seen.push(['state', f.seq]));
  link.on('event', (e) => seen.push(['event', e.ev]));
  link.start();
  await once(link, 'ready');
  const sock = fake.sockets[0];
  fake.send(sock, { ev: 'telemetry', seq: 1 });
  fake.send(sock, { ev: 'log', message: 'hello', level: 'info' });
  fake.send(sock, { ev: 'state', seq: 2 });
  fake.send(sock, { ev: 'hold', token: 'x' });
  await until(() => seen.length === 4);
  assert.deepEqual(seen, [['telemetry', 1], ['log', 'hello'], ['state', 2], ['event', 'hold']]);
});

test('reconnects after the controller drops the connection, with a fresh hello', async (t) => {
  const fake = await fakeController(t);
  const link = makeLink(t, fake);
  const downs = [];
  link.on('down', (reason) => downs.push(reason));
  link.start();
  await once(link, 'ready');
  fake.dropAll();
  await until(() => downs.length > 0);
  assert.equal(link.ready, false);
  assert.ok(link.lostReason);
  await until(() => link.ready && fake.connections >= 2);
  assert.equal(link.ready, true);
  assert.equal(fake.connections, 2);
  assert.equal(fake.received.filter((m) => m.op === 'hello').length, 2);
  assert.equal(link.lostReason, null);
});

test('keeps retrying while nothing is listening, then connects when it appears', async (t) => {
  const probe = net.createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = probe.address().port;
  await new Promise((r) => probe.close(r));

  const link = new CrioLink({ node: 'gse', host: '127.0.0.1', port, reconnectMinMs: 20, reconnectMaxMs: 60, hbHz: 50 });
  link.on('error', () => {});
  t.after(() => link.close());
  const downs = [];
  link.on('down', (r) => downs.push(r));
  link.start();
  await until(() => downs.length >= 3);
  assert.match(downs[0], /refused/);
  assert.equal(link.ready, false);
  assert.ok(link.waitingSince > 0);

  const late = net.createServer((sock) => {
    sock.setEncoding('utf8');
    sock.on('data', (d) => {
      const m = JSON.parse(d.split('\n')[0]);
      if (m.op === 'hello') sock.write(JSON.stringify({ re: m.id, ok: true, result: { proto: 1, node: 'gse', caps: [] } }) + '\n');
    });
    sock.on('error', () => {});
  });
  late.listen(port, '127.0.0.1');
  t.after(() => late.close());
  await until(() => link.ready, 2000);
  assert.equal(link.ready, true);
});

test('heartbeats go out unconditionally while the controller is heard', async (t) => {
  const fake = await fakeController(t);
  const link = makeLink(t, fake);
  link.start();
  await once(link, 'ready');
  // Keep the controller talking so the link never counts as deaf.
  const talk = setInterval(() => fake.send(fake.sockets[0], { ev: 'telemetry', seq: 0 }), 20);
  t.after(() => clearInterval(talk));
  const before = fake.hbs();
  await sleep(400);
  const sent = fake.hbs() - before;
  // 50 Hz for 0.4 s is about 20; allow for timer coarseness.
  assert.ok(sent >= 8, `only ${sent} heartbeats in 400 ms`);
  assert.equal(link.hbSending, true);
});

test('heartbeats STOP when nothing is received for the deaf window, and resume when it speaks', async (t) => {
  const fake = await fakeController(t);
  const link = makeLink(t, fake);
  link.start();
  await once(link, 'ready');

  // The controller says nothing more. The socket stays open and writable.
  await sleep(link.deafMs + 120);
  const sock = fake.sockets[0];
  assert.equal(sock.destroyed, false);
  const stopped = fake.hbs();
  await sleep(250);
  assert.equal(fake.hbs(), stopped, 'heartbeats continued to a controller that had gone silent');
  assert.equal(link.hbSending, false);

  // Anything arriving restores them.
  fake.send(sock, { ev: 'telemetry', seq: 1 });
  await until(() => fake.hbs() > stopped, 500);
  assert.ok(fake.hbs() > stopped, 'heartbeats did not resume');
  assert.equal(link.hbSending, true);
});

test('a request with no reply times out as an unknown outcome', async (t) => {
  const fake = await fakeController(t, { onMessage: () => {} });
  const link = makeLink(t, fake);
  link.start();
  await once(link, 'ready');
  const t0 = Date.now();
  await assert.rejects(link.request('valve.set', { valve: 'SV-1', state: 'open' }), (err) => {
    assert.ok(err instanceof RequestError);
    assert.equal(err.code, 'ETIMEDOUT');
    return true;
  });
  assert.ok(Date.now() - t0 >= 140);
  assert.equal(link.pending.size, 0);
});

test('a late reply after the timeout is ignored', async (t) => {
  let late;
  const fake = await fakeController(t, { onMessage: (m, sock, f) => { late = () => f.send(sock, { re: m.id, ok: true }); } });
  const link = makeLink(t, fake);
  link.start();
  await once(link, 'ready');
  await assert.rejects(link.request('safe_all'), { code: 'ETIMEDOUT' });
  late();
  await sleep(30);
  assert.equal(link.ready, true);
});

test('requests pending when the link drops are rejected, not left hanging', async (t) => {
  const fake = await fakeController(t, { onMessage: () => {} });
  const link = makeLink(t, fake, { requestTimeoutMs: 5000 });
  link.start();
  await once(link, 'ready');
  const p = link.request('valve.set', { valve: 'SV-1', state: 'open' });
  const settled = assert.rejects(p, { code: 'ECLOSED' });
  fake.dropAll();
  await settled;
});

test('a request while not connected is rejected at once', async (t) => {
  const fake = await fakeController(t);
  const link = makeLink(t, fake);
  await assert.rejects(link.request('safe_all'), { code: 'ENOTREADY' });
});

test('a controller that reports a different node id is refused', async (t) => {
  const fake = await fakeController(t, { node: 'vehicle' });
  const link = makeLink(t, fake);
  const refusals = [];
  link.on('refused', (r) => refusals.push(r));
  let ready = false;
  link.on('ready', () => { ready = true; });
  link.start();
  await until(() => refusals.length > 0);
  assert.match(refusals[0], /expected "gse".*"vehicle"/);
  assert.equal(ready, false);
  assert.equal(link.ready, false);
  await assert.rejects(link.request('valve.set', {}), { code: 'ENOTREADY' });
  // Nothing but the hello ever reached it.
  assert.ok(fake.received.every((m) => m.op === 'hello'));
});

test('a protocol version mismatch is refused', async (t) => {
  const fake = await fakeController(t, { proto: 2 });
  const link = makeLink(t, fake);
  const refusals = [];
  link.on('refused', (r) => refusals.push(r));
  link.start();
  await until(() => refusals.length > 0);
  assert.match(refusals[0], /protocol mismatch.*1.*2/);
  assert.equal(link.ready, false);
});

test('a controller that never answers hello is dropped and retried', async (t) => {
  const fake = await fakeController(t, { replyHello: false });
  const link = makeLink(t, fake);
  const downs = [];
  link.on('down', (r) => downs.push(r));
  link.start();
  await until(() => downs.length > 0);
  assert.match(downs[0], /no hello reply/);
  assert.equal(link.ready, false);
});

test('close() stops reconnecting', async (t) => {
  const fake = await fakeController(t);
  const link = makeLink(t, fake);
  link.start();
  await once(link, 'ready');
  link.close();
  const n = fake.connections;
  await sleep(150);
  assert.equal(fake.connections, n);
});
