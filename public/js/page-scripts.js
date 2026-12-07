/* page-scripts.js — the Scripts page: StandScript files, an editor with
 * completion and notebook cells, the checker's diagnostics, and the controller's
 * live view of the running program (scripts-tab.js, script-editor.js).
 *
 * cRIO drivers only. The nav tab is added by chrome.js when the connected driver
 * reports the `scripts` capability; a legacy driver never shows it, and this page,
 * opened by hand, says what it needs instead of showing an editor that cannot save.
 *
 * NO CONTROL SIDEBAR here, like the Config page and Data. The three columns (files,
 * editor, online view) want the whole window width: with the sidebar's 36% they
 * would be squeezed into an editor too narrow for a script line. Nothing on this page
 * starts a sequence or answers a hold point (that is the Control Grid and P&ID,
 * where the sidebar is), and ABORT is Escape on every page, the editor included.
 */
import { bus } from './bus.js';
import { bootPage } from './chrome.js';
import { el } from './util.js';
import { createScriptsTab, loadScriptsInfo } from './scripts-tab.js';
import { scriptsCapable } from './scripts-model.js';

const content = await bootPage('scripts', { sidebar: false });
content.classList.add('scripts-page');

const info = await loadScriptsInfo();
const capable = Boolean(info?.capable) || scriptsCapable(bus.state);

content.append(el('div.page-head', {},
  el('h1', { text: 'Scripts' }),
  el('span.sub', { text: info?.dir ? info.dir : 'StandScript' }),
  capable ? el('div.sc-keys', {},
    keyHint('Ctrl+S', 'save'),
    keyHint('Ctrl+Space', 'complete'),
    keyHint('Ctrl+Shift+Enter', 'new cell'),
    keyHint('Tab / Shift+Tab', 'indent'),
    keyHint('Ctrl+Z', 'undo'),
    el('span.sc-key-note', { text: '`# %%` starts a cell' })) : null));

if (!capable) {
  content.append(el('div.sc-unavailable', {},
    el('h2', { text: 'Scripts need the cRIO driver' }),
    el('p', { text: 'StandScript runs on the controller, so this stand\'s driver has nowhere to run it. '
      + 'Start Ground Control with --driver=crio (the real controller) or --driver=crio-sim (the simulated one) to write, check and watch scripts.' })));
} else {
  const tab = createScriptsTab();
  const host = el('div.sc-host');
  content.append(host);
  tab.mount(host);
  // Unsaved script text is only in this browser tab until it is saved.
  window.addEventListener('beforeunload', (e) => {
    if (!tab.hasUnsaved()) return;
    e.preventDefault();
    e.returnValue = '';
  });
}

function keyHint(keys, what) {
  return el('span.sc-key', {}, el('kbd', { text: keys }), el('span', { text: what }));
}
