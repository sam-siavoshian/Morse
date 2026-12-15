// Morse's mark: the 4×4 radar the menu bar shows (app/main.js markImage) and
// the app icon carries (app/scripts/icon.mjs). One place for the site's copy:
// the header, the footer and the link preview draw it from here.

// Which of the 16 cells (row by row) are lit.
export const MARK_CELLS = [1, 2, 4, 6, 7, 8, 9, 11, 13, 14];

/** The mark as inline SVG, in the text colour unless `fill` is given. */
export function markSvg({ size = 20, fill = "currentColor", className = "mark" } = {}) {
  // Each cell is three quarters of its 6-unit step, as in the app icon and the menu bar.
  const cells = MARK_CELLS.map((i) => `<rect x="${(i % 4) * 6 + 0.75}" y="${Math.floor(i / 4) * 6 + 0.75}" width="4.5" height="4.5" rx="1.1" fill="${fill}"/>`).join("");
  return `<svg class="${className}" viewBox="0 0 24 24" width="${size}" height="${size}" aria-hidden="true" focusable="false">${cells}</svg>`;
}
