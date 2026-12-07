/**
 * ops.js — the test day's operations (OP10, OP20, ...) and which one is under way.
 *
 * Shared by every station, so it lives here and not in a browser. The LIST is
 * stand config (`ops` in stand.json, edited from the Overview's OP rail); the
 * CURRENT OP is run state, held in memory: a server restart starts the day
 * with no OP in progress, the same as it starts with every valve safe.
 */

export const DEFAULT_OPS = ['OP10', 'OP20', 'OP30', 'OP40', 'OP50'];
export const MAX_OPS = 60;
export const MAX_OP_NAME = 24;

/** What is wrong with an `ops` list, as config-store error lines. */
export function opsProblems(ops) {
  if (ops == null) return [];
  if (!Array.isArray(ops)) return ['ops must be an array of OP names'];
  const errors = [];
  if (ops.length > MAX_OPS) errors.push(`ops: at most ${MAX_OPS} OPs`);
  ops.forEach((name, i) => {
    if (typeof name !== 'string' || !name.trim()) errors.push(`ops[${i}]: must be a non-empty name`);
    else if (name.length > MAX_OP_NAME) errors.push(`ops[${i}]: "${name}" is longer than ${MAX_OP_NAME} characters`);
  });
  return errors;
}

export class OpsTracker {
  /**
   * @param {object} o
   * @param {{ get(): object, saveSection(key: string, value: any): object }} o.configStore
   * @param {(level: string, message: string, source: string) => void} o.log
   */
  constructor({ configStore, log }) {
    this.configStore = configStore;
    this.log = log;
    this.current = -1;   // index into the list; -1 = none started
  }

  get list() { return this.configStore.get().ops || DEFAULT_OPS; }

  /** For the telemetry snapshot. Clamped, so a list shortened elsewhere (the Config page) never points past its end. */
  snapshot() {
    const list = this.list;
    return { list, current: Math.min(this.current, list.length - 1) };
  }

  /** Make OP `index` the one in progress (-1: none). Everything before it reads complete. */
  setCurrent(index, who = 'operator') {
    const list = this.list;
    if (!Number.isInteger(index) || index < -1 || index >= list.length) {
      return { ok: false, error: `No OP at position ${index}` };
    }
    if (index === this.snapshot().current) return { ok: true };
    this.current = index;
    this.log('info', index < 0 ? 'OP progress reset — no OP in progress' : `${list[index]} in progress`, who);
    return { ok: true };
  }

  /**
   * Replace the list (add, delete, rename). `current` is where the editor
   * says the in-progress OP now sits, since only it knows which row moved;
   * left out, the old position is kept (clamped).
   */
  setList(list, current, who = 'operator') {
    const errors = opsProblems(list);
    if (list == null) errors.push('ops: a list is required');
    if (errors.length) return { ok: false, error: errors.join('; ') };
    const names = list.map((n) => n.trim());
    if (current !== undefined && (!Number.isInteger(current) || current < -1 || current >= names.length)) {
      return { ok: false, error: `No OP at position ${current}` };
    }
    const result = this.configStore.saveSection('ops', names);
    if (!result.ok) return { ok: false, error: (result.errors || []).join('; ') || 'Could not save the OP list' };
    if (current !== undefined) this.current = current;
    this.current = Math.min(this.current, names.length - 1);
    this.log('info', `OP list edited: ${names.join(', ') || '(empty)'}`, who);
    return { ok: true };
  }
}
