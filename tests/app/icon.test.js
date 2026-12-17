// Morse's app icon: the tray's mark on its tile (app/scripts/icon.mjs), packed
// for every platform, and drawn the same way each time.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { MARK_CELLS, PNGS, drawIcon, ico, png } from "../../app/scripts/icon.mjs";
import { MARK_CELLS as SITE_CELLS, markSvg } from "../../site/mark.js";

const APP = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "app");

test("the app icon's mark is the tray's mark", () => {
  const main = readFileSync(path.join(APP, "main.js"), "utf8");
  const tray = /const on = new Set\(\[([\d, ]+)\]\)/.exec(main)?.[1].split(",").map(Number);
  assert.deepEqual(MARK_CELLS, tray, "change both together");
  assert.deepEqual(SITE_CELLS, tray, "the website's mark is the same one");
  const svg = markSvg({ size: 20 });
  assert.equal((svg.match(/<rect /g) || []).length, MARK_CELLS.length);
  assert.match(svg, /viewBox="0 0 24 24"/);
  assert.match(svg, /aria-hidden="true"/);
});

test("the website's icons are drawn from the app icon's drawing", () => {
  const SITE = path.join(APP, "..", "site", "assets");
  for (const [file, px, opts] of [["favicon.png", 64, { inset: 0 }], ["icon-512.png", 512, { inset: 0 }], ["apple-touch-icon.png", 180, { inset: 0, square: true }]]) {
    assert.deepEqual(readFileSync(path.join(SITE, file)), png(drawIcon(px, opts), px), `${file}: run node site/tools/make-icons.mjs`);
  }
});

test("the host packs the drawn icon at every size, for every platform", () => {
  const ICONS = path.join(APP, "host", "icons");
  const conf = JSON.parse(readFileSync(path.join(APP, "host", "tauri.conf.json"), "utf8"));
  assert.deepEqual([...conf.bundle.icon].sort(), [...Object.keys(PNGS), "icon.icns", "icon.ico"].map((f) => `icons/${f}`).sort(), "tauri.conf.json packs exactly what icon.mjs writes");
  for (const [file, px] of Object.entries(PNGS)) {
    assert.deepEqual(readFileSync(path.join(ICONS, file)), png(drawIcon(px), px), `${file}: run node app/scripts/icon.mjs`);
  }
  assert.deepEqual(readFileSync(path.join(ICONS, "icon.ico")), ico(), "icon.ico: run node app/scripts/icon.mjs");
  const icns = readFileSync(path.join(ICONS, "icon.icns"));
  assert.equal(icns.subarray(0, 4).toString(), "icns");
  assert.equal(icns.readUInt32BE(4), icns.length, "a whole .icns");
});

test("the .ico lists each size and points at its PNG", () => {
  const sizes = [16, 256];
  const file = ico(sizes);
  assert.deepEqual([file.readUInt16LE(0), file.readUInt16LE(2), file.readUInt16LE(4)], [0, 1, 2]);
  for (const [i, px] of sizes.entries()) {
    const e = 6 + 16 * i;
    assert.equal(file[e], px === 256 ? 0 : px, "256 is written as 0");
    const size = file.readUInt32LE(e + 8), at = file.readUInt32LE(e + 12);
    assert.deepEqual(file.subarray(at, at + size), png(drawIcon(px), px));
  }
});

test("drawn the same each time: corners clear, tile dark, the lit cells light, unlit ones dark", () => {
  const px = 128, a = drawIcon(px);
  assert.deepEqual(a, drawIcon(px), "deterministic");
  const at = (x, y) => [...a.subarray((y * px + x) * 4, (y * px + x) * 4 + 4)];
  assert.equal(at(2, 2)[3], 0, "the corner is clear");
  assert.ok(at(64, 24)[3] === 255 && at(64, 24)[0] < 60, "the tile is dark");
  // Cell centres on the 4×4 grid (520/1024 wide, nudged 8/1024 down), at 128 px.
  const pitch = (520 / 1024 * px) / 4, x0 = px / 2 - (520 / 1024 * px) / 2 + pitch / 2, y0 = x0 + 1;
  for (let i = 0; i < 16; i++) {
    const [r] = at(Math.round(x0 + (i % 4) * pitch), Math.round(y0 + Math.floor(i / 4) * pitch));
    if (MARK_CELLS.includes(i)) assert.ok(r > 200, `cell ${i} is lit (${r})`);
    else assert.ok(r < 60, `cell ${i} is dark (${r})`);
  }
  const file = png(a, px);
  assert.equal(file.subarray(1, 4).toString(), "PNG");
});
