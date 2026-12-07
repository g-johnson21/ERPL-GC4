/* tab-zoom.js — Ctrl +/-/0 and Ctrl+wheel zoom THIS tab only.
 *
 * The browser's own zoom is per site, so every GC tab on a station moves
 * together. This takes those keys over and applies a CSS zoom to the page,
 * remembered in sessionStorage, which is per tab. The browser menu's zoom
 * still works and still applies to every tab, on top of this.
 *
 * Under that zoom getBoundingClientRect, clientX/Y and innerWidth/Height are
 * in screen px, but style.left/top/width are CSS px that get multiplied by the
 * zoom: divide by tabZoom() (or use cssRect) before writing a position. CSS
 * viewport units are divided by --tab-zoom for the same reason.
 */
import { toast } from './util.js';

const KEY = 'gc4-tab-zoom';
export const ZOOM_STEPS = [0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2];

/** The step after `z` in direction `dir` (+1 / -1), or 1 for dir 0. Clamped to the ends. */
export function nextZoom(z, dir) {
  if (dir === 0) return 1;
  const i = dir > 0 ? ZOOM_STEPS.findIndex((s) => s > z + 1e-6) : ZOOM_STEPS.findLastIndex((s) => s < z - 1e-6);
  return i < 0 ? z : ZOOM_STEPS[i];
}

/** The zoom this tab applies, 1 when none. */
export const tabZoom = () => document.documentElement.currentCSSZoom || 1;

/** getBoundingClientRect in the CSS px that style.left/top take. */
export function cssRect(node) {
  const z = tabZoom(), r = node.getBoundingClientRect();
  return new DOMRect(r.x / z, r.y / z, r.width / z, r.height / z);
}

function read() {
  try {
    const z = Number(sessionStorage.getItem(KEY));
    return ZOOM_STEPS.includes(z) ? z : 1;
  } catch { return 1; }
}

// The inline script in each page's <head> does the same before first paint.
function apply(z) {
  const root = document.documentElement.style;
  root.zoom = z === 1 ? '' : String(z);
  if (z === 1) root.removeProperty('--tab-zoom'); else root.setProperty('--tab-zoom', String(z));
  // Every fit on the page (header, sidebar, Overview) re-measures on resize.
  window.dispatchEvent(new Event('resize'));
}

function step(dir) {
  const z = nextZoom(read(), dir);
  try { sessionStorage.setItem(KEY, String(z)); } catch { /* still applied, just not remembered */ }
  apply(z);
  toast(`Zoom ${Math.round(z * 100)}% — this tab only`, 'info', 1500);
}

export function initTabZoom() {
  // Also corrects whatever the <head> script applied, which only range-checks.
  if (read() !== tabZoom()) apply(read());
  document.addEventListener('keydown', (e) => {
    if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
    const dir = { '=': 1, '+': 1, '-': -1, '_': -1, '0': 0 }[e.key];
    if (dir === undefined) return;
    e.preventDefault();
    step(dir);
  });
  window.addEventListener('wheel', (e) => {
    // defaultPrevented: the page's own Ctrl+wheel (P&ID, sequence timeline) had it.
    if (!e.ctrlKey || !e.deltaY || e.defaultPrevented) return;
    e.preventDefault();
    step(e.deltaY < 0 ? 1 : -1);
  }, { passive: false });
}
