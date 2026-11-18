/* script-keys.js — which editor action a key press means, and the rule that
 * Escape is never one of them.
 *
 * ESCAPE IS ABORT, on every page and inside every text field (chrome.js). The
 * editor, and its completion popup above all (a popup is where an editor
 * usually spends Escape), must leave it alone: not handle it, not
 * preventDefault it, not stop it. editorKeyAction() returns null for Escape
 * before it looks at anything else, and handleEditorKeydown() never calls
 * stopPropagation or stopImmediatePropagation for any key. script-keys.test.js
 * runs an Escape through the editor's handler with the popup open and proves the
 * page-level ABORT handler still gets it.
 */

/**
 * The action for a keydown, or null when the editor has no opinion (the browser
 * and the page then see the key untouched).
 * @param {{key:string, code?:string, ctrlKey?:boolean, shiftKey?:boolean, altKey?:boolean, metaKey?:boolean}} e
 * @param {{popupOpen?:boolean}} [st]
 */
export function editorKeyAction(e, st = {}) {
  // First, before anything can match: see the header comment.
  if (e.key === 'Escape') return null;

  const mod = Boolean(e.ctrlKey || e.metaKey);
  const key = e.key;
  const lower = key.length === 1 ? key.toLowerCase() : key;

  if (mod && !e.altKey) {
    if (lower === 's' && !e.shiftKey) return 'save';
    if (lower === 'z') return e.shiftKey ? 'redo' : 'undo';
    if (lower === 'y' && !e.shiftKey) return 'redo';
    if (e.code === 'Space' || key === ' ') return 'complete';
    if (key === 'Enter' && e.shiftKey) return 'insertCell';
    return null;
  }
  if (e.altKey) return null;

  if (st.popupOpen && !e.shiftKey) {
    if (key === 'ArrowDown') return 'popupNext';
    if (key === 'ArrowUp') return 'popupPrev';
    if (key === 'PageDown') return 'popupPageNext';
    if (key === 'PageUp') return 'popupPagePrev';
    if (key === 'Tab' || key === 'Enter') return 'popupAccept';
  }
  if (key === 'Tab') return e.shiftKey ? 'dedent' : 'indent';
  if (key === 'Enter' && !e.shiftKey) return 'newline';
  if (key === 'Backspace' && !e.shiftKey) return 'backspace';
  return null;
}

/**
 * Run a keydown through the editor. `deps.popupOpen()` says whether the
 * completion popup is showing; `deps.run(action)` does the action and returns
 * whether it handled the key (a Backspace outside leading whitespace, say, is
 * left to the browser). Only a handled key is preventDefault()ed, and no key is
 * ever stopped from propagating. Returns whether the key was handled.
 */
export function handleEditorKeydown(e, deps) {
  const action = editorKeyAction(e, { popupOpen: deps.popupOpen() });
  if (!action) return false;
  if (!deps.run(action)) return false;
  e.preventDefault();
  return true;
}
