/* script-scroll.js — keep the caret's line on screen, as pure maths.
 *
 * The editor is a textarea, which scrolls the caret into view on its own when
 * the user types, but not when the text is set from code (a completion, an
 * indent, a fold, a jump to a diagnostic), and never leaves a margin: the new
 * line lands flush on the bottom edge. This computes the scrollTop that keeps
 * the caret line visible with a few lines of margin on either side.
 */

/**
 * @param {object} o
 * @param {number} o.scrollTop   current scroll offset, px
 * @param {number} o.viewportH   visible height, px (excluding a horizontal scrollbar)
 * @param {number} o.row         caret row, 0-based
 * @param {number} o.lineH       px per row
 * @param {number} [o.margin]    rows of context to keep above and below
 * @param {number} [o.contentH]  total scrollable height; the result never exceeds the end of it
 * @returns {number} the scrollTop to use (unchanged when the line is already comfortably visible)
 */
export function scrollForCaret({ scrollTop, viewportH, row, lineH, margin = 3, contentH = Infinity }) {
  // A pane too short for the margin on both sides gets what fits, not an oscillation.
  const m = Math.max(0, Math.min(margin, Math.floor((viewportH - lineH) / (2 * lineH)))) * lineH;
  const top = row * lineH;
  const bottom = top + lineH;
  let next = scrollTop;
  if (top - m < next) next = top - m;
  else if (bottom + m > next + viewportH) next = bottom + m - viewportH;
  const max = Math.max(0, contentH - viewportH);
  return Math.max(0, Math.min(next, max));
}

/**
 * Jumping to a line (a diagnostic, a fault): if it is not comfortably visible,
 * put it about a third of the way down, where the eye looks, rather than at the
 * very edge.
 */
export function scrollForJump({ scrollTop, viewportH, row, lineH, margin = 3, contentH = Infinity }) {
  const kept = scrollForCaret({ scrollTop, viewportH, row, lineH, margin, contentH });
  if (kept === scrollTop) return scrollTop;
  const max = Math.max(0, contentH - viewportH);
  return Math.max(0, Math.min(row * lineH - Math.floor(viewportH / 3), max));
}

/** Rows that fit in a pane (at least 1). */
export const visibleRows = (viewportH, lineH) => Math.max(1, Math.floor(viewportH / lineH));
