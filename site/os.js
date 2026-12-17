// The logos of the systems Morse runs on (site/assets/img/os.svg): macOS,
// Windows and Linux. Each is a <use> of the one sprite, so the pages don't
// repeat the drawings. They take the text colour and are hidden from screen
// readers: the words next to them say the same.

const VIEW = { apple: "0 0 17 20", windows: "0 0 24 24", linux: "0 0 24 24" };

export const OS_ICONS = Object.keys(VIEW);

export function osIcon(name, size = 16, attrs = "") {
  if (!VIEW[name]) throw new Error(`no icon for ${name}`);
  const [, , w, h] = VIEW[name].split(" ").map(Number);
  const width = Math.round((size * w) / h);
  return `<svg class="os-icon os-${name}" viewBox="${VIEW[name]}" width="${width}" height="${size}" aria-hidden="true" focusable="false"${attrs ? ` ${attrs}` : ""}><use href="/assets/img/os.svg#${name}"/></svg>`;
}
