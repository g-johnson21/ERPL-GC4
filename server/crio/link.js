/**
 * link.js — GC's TCP client for ONE controller node (docs/crio/PROTOCOL.md).
 *
 * Connects, says hello, keeps the heartbeat going, matches replies to
 * requests, and hands telemetry and events to whoever is listening. If the
 * connection drops it reconnects with a capped backoff. It knows nothing about
 * valves or the stand; that is remote-stand.js, which owns one of these per
 * node.
 *
 * THE HEARTBEAT RULES (PROTOCOL section 5, both learned on the PANDA)
 *   - `hb` goes out at 5 Hz from the moment the socket connects, whatever the
 *     stand is doing: never gated on arm state or operator activity.
 *   - It STOPS when nothing at all has arrived from the controller for
 *     `deafMs` (1 s), although the socket is still writable. A failure that
 *     lets us talk but not listen must hand the stand back to the
 *     controller's own watchdog rather than keep it quietly satisfied. It
 *     starts again the moment something arrives.
 *
 * WRONG NODE
 *   The hello reply names the node. If it is not the one this link was
 *   configured to expect, the connection is refused: commanding "gse" valves
 *   through whatever else answered at that address would be worse than not
 *   connecting. It keeps retrying, slowly, because the address may be fixed
 *   on the other end.
 *
 * Events: 'ready'(hello result), 'down'(reason), 'refused'(reason),
 * 'telemetry'(frame), 'state'(frame), 'log'(event), 'event'(any other ev).
 */
import net from 'node:net';
import { EventEmitter } from 'node:events';

export const PROTO = 1;

export class RequestError extends Error {
  /** @param {'ENOTREADY'|'ETIMEDOUT'|'ECLOSED'} code */
  constructor(message, code) {
    super(message);
    this.name = 'RequestError';
    this.code = code;
  }
}

export class CrioLink extends EventEmitter {
  /**
   * @param {object} o
   * @param {string} o.node            node id the controller must report
   * @param {string} o.host
   * @param {number} o.port
   * @param {string} [o.token]
   * @param {'commander'|'monitor'} [o.role]
   * @param {string} [o.client]
   * @param {number} [o.hbHz]               heartbeat rate
   * @param {number} [o.deafMs]             silence after which hb stops
   * @param {number} [o.requestTimeoutMs]
   * @param {number} [o.helloTimeoutMs]
   * @param {number} [o.reconnectMinMs]
   * @param {number} [o.reconnectMaxMs]
   */
  constructor({
    node, host, port, token, role = 'commander', client = 'gc4',
    hbHz = 5, deafMs = 1000, requestTimeoutMs = 2000, helloTimeoutMs = 2000,
    reconnectMinMs = 250, reconnectMaxMs = 3000,
  }) {
    super();
    if (!node) throw new Error('CrioLink needs the node id it expects');
    Object.assign(this, { node, host, port, token, role, client, hbHz, deafMs, requestTimeoutMs, helloTimeoutMs, reconnectMinMs, reconnectMaxMs });

    this.socket = null;
    this.hello = null;           // the hello result while ready
    this._helloId = undefined;   // id of the hello request in flight on this connection
    this.started = false;
    this.closing = false;
    this.nextId = 1;
    this.pending = new Map();    // id -> {resolve, reject, timer}
    this.lastRxAt = 0;           // ms epoch of the last byte from the controller
    this.waitingSince = null;    // ms epoch of the first attempt since the last link
    this.lostReason = null;
    this.hbTimer = null;
    this.helloTimer = null;
    this.reconnectTimer = null;
    this.backoff = reconnectMinMs;
    this.hbSent = 0;
    this.hbSending = false;      // whether the most recent hb tick sent one
  }

  /** The hello reply has been accepted: requests can be made. */
  get ready() { return this.hello !== null; }

  start() {
    if (this.started) return;
    this.started = true;
    this.closing = false;
    this.waitingSince = Date.now();
    this.connect();
  }

  connect() {
    if (this.closing) return;
    const socket = net.createConnection({ host: this.host, port: this.port });
    this.socket = socket;
    socket.setNoDelay(true);
    socket.setEncoding('utf8');
    let buf = '';

    socket.on('connect', () => {
      // `lastRxAt` is the deafness clock, so it starts at the connect: a
      // controller that accepts and then says nothing gets one second of
      // heartbeats, not none and not forever.
      this.lastRxAt = Date.now();
      this._helloId = this.newId();
      this.send({ op: 'hello', id: this._helloId, args: { proto: PROTO, role: this.role, client: this.client, ...(this.token ? { token: this.token } : {}) } }, true);
      this.helloTimer = setTimeout(() => {
        this.drop(`no hello reply within ${this.helloTimeoutMs} ms`);
      }, this.helloTimeoutMs);
      this.startHeartbeat();
    });

    socket.on('data', (chunk) => {
      if (this.socket !== socket) return;
      this.lastRxAt = Date.now();
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (line.trim()) this.onLine(line);
      }
    });

    socket.on('error', (err) => {
      if (this.socket !== socket) return;
      this.drop(err.code === 'ECONNREFUSED' ? 'connection refused' : err.message);
    });
    socket.on('close', () => {
      if (this.socket !== socket) return;
      this.drop('connection closed');
    });
  }

  newId() { return this.nextId++; }

  /** Write one message. `force` skips the ready check (hello itself). */
  send(msg, force = false) {
    const s = this.socket;
    if (!s || s.destroyed || !s.writable || (!force && !this.ready)) return false;
    s.write(JSON.stringify(msg) + '\n');
    return true;
  }

  onLine(line) {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (!msg || typeof msg !== 'object') return;

    if (msg.re !== undefined && msg.re !== null) {
      if (this._helloId !== undefined && msg.re === this._helloId) return this.onHello(msg);
      const p = this.pending.get(msg.re);
      if (p) {
        clearTimeout(p.timer);
        this.pending.delete(msg.re);
        p.resolve(msg);
      }
      return;
    }
    if (!this.ready) return;
    switch (msg.ev) {
      case 'telemetry': this.emit('telemetry', msg); break;
      case 'state': this.emit('state', msg); break;
      case 'log': this.emit('log', msg); break;
      default: if (msg.ev) this.emit('event', msg);
    }
  }

  onHello(msg) {
    clearTimeout(this.helloTimer);
    this.helloTimer = null;
    if (!msg.ok) return this.refuse(msg.error || 'hello refused');
    const r = msg.result || {};
    if (r.proto !== PROTO) {
      return this.refuse(`protocol mismatch: GC speaks ${PROTO}, the controller speaks ${r.proto}`);
    }
    if (r.node !== this.node) {
      return this.refuse(`wrong node: expected "${this.node}" at ${this.host}:${this.port}, it says "${r.node}"`);
    }
    this.hello = r;
    this.backoff = this.reconnectMinMs;
    this.lostReason = null;
    this.waitingSince = null;
    this.emit('ready', r);
  }

  refuse(reason) {
    this.emit('refused', reason);
    this.drop(reason);
  }

  startHeartbeat() {
    clearInterval(this.hbTimer);
    this.hbTimer = setInterval(() => {
      const deaf = Date.now() - this.lastRxAt > this.deafMs;
      // Sent unconditionally, EXCEPT when the controller has gone silent.
      if (deaf || !this.ready) { this.hbSending = false; return; }
      this.hbSending = this.send({ op: 'hb' });
      if (this.hbSending) this.hbSent++;
    }, 1000 / this.hbHz);
    this.hbTimer.unref?.();
  }

  /** Tear the connection down and, unless closing, try again after the backoff. */
  drop(reason) {
    const socket = this.socket;
    this.socket = null;
    clearInterval(this.hbTimer);
    this.hbTimer = null;
    clearTimeout(this.helloTimer);
    this.helloTimer = null;
    this.hbSending = false;
    this._helloId = undefined;
    const wasReady = this.ready;
    this.hello = null;
    if (socket) { socket.removeAllListeners('data'); socket.on('error', () => {}); socket.destroy(); }

    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new RequestError(`link to ${this.node} dropped: ${reason}`, 'ECLOSED'));
      this.pending.delete(id);
    }
    if (this.closing) return;

    this.lostReason = reason;
    if (this.waitingSince === null) this.waitingSince = Date.now();
    this.emit('down', reason, wasReady);
    this.reconnectTimer = setTimeout(() => { this.reconnectTimer = null; this.connect(); }, this.backoff);
    this.reconnectTimer.unref?.();
    this.backoff = Math.min(this.reconnectMaxMs, this.backoff * 2);
  }

  /**
   * Send a request and wait for its reply.
   * Resolves with the reply object ({re, ok, error?, state?, ...}) whether or
   * not the controller accepted it. Rejects with a RequestError when there was
   * no answer: ENOTREADY (not connected), ETIMEDOUT (outcome unknown, the next
   * telemetry frame is the truth) or ECLOSED (dropped before the reply).
   */
  request(op, args = {}, { src, timeoutMs = this.requestTimeoutMs } = {}) {
    if (!this.ready) return Promise.reject(new RequestError(`${this.node} is not connected`, 'ENOTREADY'));
    const id = this.newId();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new RequestError(`no reply from ${this.node} to ${op} within ${timeoutMs} ms`, 'ETIMEDOUT'));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      if (!this.send({ op, id, ...(src ? { src } : {}), args })) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new RequestError(`${this.node} is not connected`, 'ENOTREADY'));
      }
    });
  }

  close() {
    this.closing = true;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.drop('closed');
    this.started = false;
  }
}
