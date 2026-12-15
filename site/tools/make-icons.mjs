// The site's icons, from the same drawing as the app icon (app/scripts/icon.mjs):
//
//   site/assets/favicon.png            64 px, the tile filling the square
//   site/assets/icon-512.png           512 px, the same
//   site/assets/apple-touch-icon.png   180 px, a plain square: iOS rounds it
//
//   node site/tools/make-icons.mjs
//
// The results are committed, so the site build needs nothing.

import { writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { drawIcon, png } from "../../app/scripts/icon.mjs";

const ASSETS = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "assets");
for (const [file, px, opts] of [
  ["favicon.png", 64, { inset: 0 }],
  ["icon-512.png", 512, { inset: 0 }],
  ["apple-touch-icon.png", 180, { inset: 0, square: true }],
]) {
  writeFileSync(path.join(ASSETS, file), png(drawIcon(px, opts), px));
  console.log(`icons: site/assets/${file}`);
}
