/**
 * Which editor action a key means (script-keys.js), and the safety rule that
 * ESCAPE IS ABORT: the editor and its completion popup never take it.
 *
 *   node --test public/js/script-keys.test.js
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { editorKeyAction, handleEditorKeydown } from './script-keys.js';

/** A keydown stand-in that records what was done to it, and bubbles like the DOM does. */
function fakeKey(init) {
  const calls = [];
  return {
    key: '', ctrlKey: false, shiftKey: false, altKey: false, metaKey: false, defaultPrevented: false, cancelBubble: false,
    ...init,
    calls,
    preventDefault() { this.defaultPrevented = true; calls.push('preventDefault'); },
    stopPropagation() { this.cancelBubble = true; calls.push('stopPropagation'); },
    stopImmediatePropagation() { this.cancelBubble = true; calls.push('stopImmediatePropagation'); },
  };
}

/** Listeners in bubble order: the textarea's own, then the page's. Stops at stopPropagation, as the DOM does. */
function dispatch(event, listeners) {
  for (const fn of listeners) {
    fn(event);
    if (event.cancelBubble) break;
  }
}

test('ESCAPE reaches the page-level ABORT handler from the editor, with the completion popup open or closed', () => {
  for (const popupOpen of [true, false]) {
    let aborted = 0;
    let abortSawDefaultPrevented = null;
    // The editor's textarea keydown listener, as scripts-editor.js wires it.
    const editor = (e) => handleEditorKeydown(e, {
      popupOpen: () => popupOpen,
      run: () => { throw new Error('the editor must not run any action for Escape'); },
    });
    // The station-wide handler in chrome.js, reduced to its Escape branch.
    const page = (e) => { if (e.key === 'Escape') { abortSawDefaultPrevented = e.defaultPrevented; e.preventDefault(); aborted++; } };

    const esc = fakeKey({ key: 'Escape', code: 'Escape' });
    dispatch(esc, [editor, page]);
    assert.equal(aborted, 1, `Escape aborts (popup ${popupOpen ? 'open' : 'closed'})`);
    assert.equal(abortSawDefaultPrevented, false, 'the editor did not touch the event before the page saw it');
    assert.deepEqual(esc.calls, ['preventDefault'], 'only the page called preventDefault; nothing stopped propagation');
  }
});

test('Escape means nothing to the editor, in every modifier combination and popup state', () => {
  for (const popupOpen of [true, false]) {
    for (let bits = 0; bits < 16; bits++) {
      const e = { key: 'Escape', code: 'Escape', ctrlKey: !!(bits & 1), shiftKey: !!(bits & 2), altKey: !!(bits & 4), metaKey: !!(bits & 8) };
      assert.equal(editorKeyAction(e, { popupOpen }), null, `bits ${bits}`);
    }
  }
});

test('no key the editor handles is ever stopped from propagating', () => {
  const keys = [
    { key: 's', ctrlKey: true }, { key: 'z', ctrlKey: true }, { key: 'y', ctrlKey: true }, { key: ' ', code: 'Space', ctrlKey: true },
    { key: 'Enter', ctrlKey: true, shiftKey: true }, { key: 'ArrowDown' }, { key: 'ArrowUp' }, { key: 'Tab' }, { key: 'Enter' },
    { key: 'Backspace' }, { key: 'Tab', shiftKey: true },
  ];
  for (const k of keys) {
    const e = fakeKey(k);
    const handled = handleEditorKeydown(e, { popupOpen: () => true, run: () => true });
    assert.equal(handled, true, JSON.stringify(k));
    assert.deepEqual(e.calls, ['preventDefault'], JSON.stringify(k));
  }
});

test('a key the editor declines is left entirely alone', () => {
  const e = fakeKey({ key: 'Backspace' });
  assert.equal(handleEditorKeydown(e, { popupOpen: () => false, run: () => false }), false);
  assert.deepEqual(e.calls, [], 'an ordinary Backspace is the browser\'s');
  const x = fakeKey({ key: 'x' });
  assert.equal(handleEditorKeydown(x, { popupOpen: () => false, run: () => { throw new Error('no'); } }), false);
});

test('the key map', () => {
  const a = (init, popupOpen = false) => editorKeyAction({ ctrlKey: false, shiftKey: false, altKey: false, metaKey: false, ...init }, { popupOpen });
  assert.equal(a({ key: 's', ctrlKey: true }), 'save');
  assert.equal(a({ key: 'S', metaKey: true }), 'save');
  assert.equal(a({ key: 'z', ctrlKey: true }), 'undo');
  assert.equal(a({ key: 'Z', ctrlKey: true, shiftKey: true }), 'redo');
  assert.equal(a({ key: 'y', ctrlKey: true }), 'redo');
  assert.equal(a({ key: ' ', code: 'Space', ctrlKey: true }), 'complete');
  assert.equal(a({ key: 'Enter', ctrlKey: true, shiftKey: true }), 'insertCell');
  assert.equal(a({ key: 'Enter', ctrlKey: true }), null);
  assert.equal(a({ key: 'Tab' }), 'indent');
  assert.equal(a({ key: 'Tab', shiftKey: true }), 'dedent');
  assert.equal(a({ key: 'Enter' }), 'newline');
  assert.equal(a({ key: 'Enter', shiftKey: true }), null);
  assert.equal(a({ key: 'Backspace' }), 'backspace');
  assert.equal(a({ key: 'a' }), null);
  assert.equal(a({ key: 'Tab', altKey: true }), null);
  // The popup takes the arrows, Tab and Enter while it is open, and gives them back when it is closed.
  assert.equal(a({ key: 'ArrowDown' }, true), 'popupNext');
  assert.equal(a({ key: 'ArrowUp' }, true), 'popupPrev');
  assert.equal(a({ key: 'Tab' }, true), 'popupAccept');
  assert.equal(a({ key: 'Enter' }, true), 'popupAccept');
  assert.equal(a({ key: 'PageDown' }, true), 'popupPageNext');
  assert.equal(a({ key: 'Tab', shiftKey: true }, true), 'dedent', 'Shift+Tab is still dedent');
  assert.equal(a({ key: 'ArrowDown' }, false), null);
  assert.equal(a({ key: 'Enter' }, false), 'newline');
});
