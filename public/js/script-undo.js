/* script-undo.js — the script editor's own undo history.
 *
 * WHY NOT THE TEXTAREA'S. A textarea keeps undo only for edits the browser made
 * itself; assigning `.value` (which folding a cell, accepting a completion,
 * a block indent or the Backspace-to-indent-stop all do) wipes it, and
 * `document.execCommand('insertText')` is deprecated and does not exist in every
 * browser. So the editor keeps its own history of whole states, {text, folds,
 * selection}, and handles Ctrl+Z / Ctrl+Y itself. Every edit, native typing or
 * programmatic, lands here, so undo works across all of them, folds included.
 *
 * Pure: no DOM, no clock of its own (the caller passes `now`).
 */

const TYPING = new Set(['type', 'delete']);

export function createUndoStack({ limit = 300, groupMs = 1000 } = {}) {
  let states = [];
  let at = -1;
  let lastKind = null;
  let lastAt = 0;

  return {
    /** A new baseline: a file was opened. Forgets everything. */
    reset(state) { states = [state]; at = 0; lastKind = null; lastAt = 0; },

    /**
     * Note the state after an edit. Consecutive typing (or consecutive deleting)
     * within `groupMs` is one undo step, as in any editor; anything else is its
     * own step. Recording drops whatever was left to redo.
     */
    record(state, kind = 'other', now = 0) {
      if (at < 0) { this.reset(state); return; }
      states.length = at + 1;
      const group = TYPING.has(kind) && kind === lastKind && now - lastAt <= groupMs && at > 0;
      if (group) states[at] = state;
      else {
        states.push(state);
        at++;
        if (states.length > limit) { states.shift(); at--; }
      }
      lastKind = kind;
      lastAt = now;
    },

    /** The state to go back to, or null. */
    undo() {
      if (at <= 0) return null;
      lastKind = null;
      at--;
      return states[at];
    },
    redo() {
      if (at < 0 || at >= states.length - 1) return null;
      lastKind = null;
      at++;
      return states[at];
    },
    get canUndo() { return at > 0; },
    get canRedo() { return at >= 0 && at < states.length - 1; },
    /** The state the history currently stands on. */
    get current() { return states[at] ?? null; },
  };
}
