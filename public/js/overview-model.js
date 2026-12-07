/* overview-model.js — the Overview page's pure logic (no DOM), so it can be tested. */

/** The log file an OP starts: its name lowercased, only [a-z0-9_-] kept. "OP 10" -> "op10". */
export function opLogName(name) {
  return String(name ?? '').toLowerCase().replace(/[^a-z0-9_-]/g, '') || 'op';
}

/** Where OP `i` stands when OP `current` is in progress (-1: none started). */
export function opState(i, current) {
  if (current < 0 || i > current) return 'pending';
  return i === current ? 'active' : 'complete';
}

/** What + suggests: the next multiple of ten after the highest OPnn in the list. */
export function nextOpName(list) {
  let top = 0;
  for (const name of list) {
    const m = /^OP\s*(\d+)$/i.exec(String(name).trim());
    if (m) top = Math.max(top, Number(m[1]));
  }
  return `OP${(Math.floor(top / 10) + 1) * 10}`;
}

/** Where the in-progress OP sits after OP `removed` is deleted: it follows its row, or falls back one. */
export function currentAfterDelete(current, removed) {
  if (current < 0 || removed > current) return current;
  return current - 1;
}

/**
 * Sensor groups split into two runs at a group boundary, so each half's
 * height (a head row per group plus its sensors) is as even as it can be.
 * Order is kept: the left run reads first. One group, or none, stays whole.
 */
export function splitGroups(groups) {
  const rows = (g) => 1 + g.sensors.length;
  const total = groups.reduce((n, g) => n + rows(g), 0);
  let best = groups.length, bestH = Infinity, acc = 0;
  for (let i = 1; i < groups.length; i++) {
    acc += rows(groups[i - 1]);
    const h = Math.max(acc, total - acc);
    if (h < bestH) { bestH = h; best = i; }
  }
  return [groups.slice(0, best), groups.slice(best)];
}
