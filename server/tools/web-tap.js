/**
 * web-tap.js — the raw PANDA serial tap, for the Overview page.
 *
 * The same bytes TapHub relays to a terminal (hooked from the driver's onRaw
 * whether or not --panda-tap was given), rendered printable and batched onto
 * the SSE stream as `tap` events. Off until an operator turns it on; while
 * off nothing is kept. Batched every `intervalMs` and capped at `max` lines
 * per batch (oldest dropped, and counted), so a chattering board cannot flood
 * the stream the telemetry rides on.
 *
 * Operator stations only: index.js sends these to control-port connections,
 * never to the spectator port, for the reason tap-hub.js binds loopback.
 */

/** Bytes as one printable line: ASCII as is, `\` doubled, everything else `\r` `\n` `\t` or `\xNN`. */
export function renderTapBytes(bytes) {
  let out = '';
  for (const b of bytes) {
    if (b === 0x5c) out += '\\\\';
    else if (b >= 0x20 && b < 0x7f) out += String.fromCharCode(b);
    else if (b === 0x0a) out += '\\n';
    else if (b === 0x0d) out += '\\r';
    else if (b === 0x09) out += '\\t';
    else out += `\\x${b.toString(16).padStart(2, '0')}`;
  }
  return out;
}

export class WebTap {
  /** @param {{ send: (batch: { lines: object[], dropped: number }) => void, max?: number, intervalMs?: number }} o */
  constructor({ send, max = 500, intervalMs = 200 }) {
    this.send = send;
    this.max = max;
    this.intervalMs = intervalMs;
    this.enabled = false;
    this.pending = [];
    this.dropped = 0;
    this.timer = null;
  }

  setEnabled(on) {
    on = Boolean(on);
    if (on === this.enabled) return;
    this.enabled = on;
    this.pending = [];
    this.dropped = 0;
    clearInterval(this.timer);
    this.timer = on ? setInterval(() => this.flush(), this.intervalMs) : null;
    this.timer?.unref?.();
  }

  /** One framed line, `direction` 'rx' | 'tx', exactly as it crossed the link. */
  write(direction, bytes) {
    if (!this.enabled) return;
    this.pending.push({ t: Date.now(), dir: direction, text: renderTapBytes(bytes) });
    if (this.pending.length > this.max) { this.pending.shift(); this.dropped++; }
  }

  flush() {
    if (!this.pending.length && !this.dropped) return;
    const batch = { lines: this.pending, dropped: this.dropped };
    this.pending = [];
    this.dropped = 0;
    this.send(batch);
  }
}
