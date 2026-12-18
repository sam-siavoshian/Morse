#!/usr/bin/env node
// Draws Morse's app icon from its mark, the same 4×4 radar the tray shows
// (main.js markImage), and writes the icons the host packs
// (app/host/tauri.conf.json bundle.icon):
//
//   app/host/icons/32x32.png, 128x128.png, 128x128@2x.png, icon.png (512 px)
//   app/host/icons/icon.ico    Windows: 16 to 256 px, each a PNG
//   app/host/icons/icon.icns   macOS, from an iconset at every size Apple asks for (needs macOS's iconutil)
//
//   node app/scripts/icon.mjs
//
// No packages: the shapes are drawn into a pixel buffer here (4×4 samples a
// pixel for smooth edges) and written as a PNG with node:zlib. Change the mark
// in MARK_CELLS and in main.js's markImage together.

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ICONS = path.join(HERE, "..", "host", "icons");

// The PNGs the host packs: file name → size in pixels.
export const PNGS = { "32x32.png": 32, "128x128.png": 128, "128x128@2x.png": 256, "icon.png": 512 };
export const ICO_SIZES = [16, 24, 32, 48, 64, 256];

// Which of the 16 cells (row by row) are lit: the tray's mark.
export const MARK_CELLS = [1, 2, 4, 6, 7, 8, 9, 11, 13, 14];

// The tile: Apple's macOS icon grid (an 824 px rounded square on a 1024 canvas),
// near-black with a faint light from the top. No shadow: the Dock and Finder add their own.
const TILE = { inset: 100, exponent: 5 };              // a superellipse: the continuous corner macOS draws
const TOP = [30, 30, 33], BOTTOM = [11, 11, 12];       // desaturated, almost black
const CELL = [244, 244, 246];
const GRID = { size: 520, gap: 0.24, radius: 0.22 };   // the 4×4 grid's width, the gap and corner as parts of a cell

/**
 * RGBA pixels of the icon at `px` × `px`.
 *   inset   the canvas around the tile, out of 1024 (Apple's grid: 100; a
 *           browser's icon: 0, the tile fills it)
 *   square  a plain square tile with no rounding, for iOS, which rounds it itself
 * The mark keeps its size relative to the tile.
 */
export function drawIcon(px = 1024, { inset = TILE.inset, square = false } = {}) {
  const s = px / 1024;
  const out = new Float32Array(px * px * 4);
  const SS = 4;                                         // samples per pixel, each way
  const half = 512 * s, r = (512 - inset) * s;
  const gridSize = GRID.size * ((512 - inset) / (512 - TILE.inset)) * s;
  const cellPitch = gridSize / 4;
  const cell = cellPitch * (1 - GRID.gap);
  const corner = cell * GRID.radius;
  const gridX = half - gridSize / 2 + (cellPitch - cell) / 2;
  const gridY = gridX + (8 / 824) * 2 * r;              // a touch low, so it sits in the middle to the eye

  const inTile = (x, y) => {
    const u = Math.abs(x - half) / r, v = Math.abs(y - half) / r;
    return square ? u <= 1 && v <= 1 : u ** TILE.exponent + v ** TILE.exponent <= 1;
  };
  const inRoundRect = (x, y, x0, y0, w, h, rad) => {
    if (x < x0 || y < y0 || x > x0 + w || y > y0 + h) return false;
    const cx = Math.min(Math.max(x, x0 + rad), x0 + w - rad), cy = Math.min(Math.max(y, y0 + rad), y0 + h - rad);
    return (x - cx) ** 2 + (y - cy) ** 2 <= rad * rad;
  };
  const lit = MARK_CELLS.map((i) => [gridX + (i % 4) * cellPitch, gridY + Math.floor(i / 4) * cellPitch]);
  const inMark = (x, y) => lit.some(([x0, y0]) => inRoundRect(x, y, x0, y0, cell, cell, corner));

  for (let py = 0; py < px; py++) {
    for (let pxl = 0; pxl < px; pxl++) {
      let tile = 0, mark = 0;
      for (let sy = 0; sy < SS; sy++) for (let sx = 0; sx < SS; sx++) {
        const x = pxl + (sx + 0.5) / SS, y = py + (sy + 0.5) / SS;
        if (inTile(x, y)) { tile++; if (inMark(x, y)) mark++; }
      }
      const n = SS * SS, t = tile / n, m = mark / n;
      const k = py / px;                                // light from the top
      const bg = TOP.map((c, i) => c + (BOTTOM[i] - c) * k);
      const rgb = bg.map((c, i) => c * (1 - m / Math.max(t, 1e-6)) + CELL[i] * (m / Math.max(t, 1e-6)));
      const o = (py * px + pxl) * 4;
      if (t <= 0) continue;
      for (let i = 0; i < 3; i++) out[o + i] = rgb[i];
      out[o + 3] = t * 255;
    }
  }
  return Uint8Array.from(out, (v) => Math.max(0, Math.min(255, Math.round(v))));
}

/** A PNG file from RGBA pixels. */
export function png(rgba, px) {
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (buf) => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const sum = Buffer.alloc(4); sum.writeUInt32BE(crc(body));
    return Buffer.concat([len, body, sum]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(px, 0); ihdr.writeUInt32BE(px, 4); ihdr[8] = 8; ihdr[9] = 6; // 8-bit RGBA
  const raw = Buffer.alloc(px * (px * 4 + 1));
  for (let y = 0; y < px; y++) { raw[y * (px * 4 + 1)] = 0; Buffer.from(rgba.buffer, rgba.byteOffset + y * px * 4, px * 4).copy(raw, y * (px * 4 + 1) + 1); }
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw, { level: 9 })), chunk("IEND", Buffer.alloc(0))]);
}

// A Windows .ico holding one PNG per size (Windows Vista and later read PNG entries).
export function ico(sizes = ICO_SIZES, draw = (px) => png(drawIcon(px), px)) {
  const images = sizes.map((px) => ({ px, data: draw(px) }));
  const head = Buffer.alloc(6 + 16 * images.length);
  head.writeUInt16LE(0, 0); head.writeUInt16LE(1, 2); head.writeUInt16LE(images.length, 4);
  let offset = head.length;
  images.forEach(({ px, data }, i) => {
    const e = 6 + 16 * i;
    head[e] = px >= 256 ? 0 : px; head[e + 1] = px >= 256 ? 0 : px; // 0 means 256
    head.writeUInt16LE(1, e + 4); head.writeUInt16LE(32, e + 6);    // planes, bits a pixel
    head.writeUInt32LE(data.length, e + 8); head.writeUInt32LE(offset, e + 12);
    offset += data.length;
  });
  return Buffer.concat([head, ...images.map((i) => i.data)]);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  mkdirSync(ICONS, { recursive: true });
  for (const [file, px] of Object.entries(PNGS)) writeFileSync(path.join(ICONS, file), png(drawIcon(px), px));
  writeFileSync(path.join(ICONS, "icon.ico"), ico());
  console.log(`icon: app/host/icons/{${Object.keys(PNGS).join(",")},icon.ico}`);
  if (process.platform === "darwin") {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "morse-icon-"));
    const set = path.join(tmp, "icon.iconset");
    mkdirSync(set);
    for (const size of [16, 32, 128, 256, 512]) {
      writeFileSync(path.join(set, `icon_${size}x${size}.png`), png(drawIcon(size), size));
      writeFileSync(path.join(set, `icon_${size}x${size}@2x.png`), png(drawIcon(size * 2), size * 2));
    }
    execFileSync("/usr/bin/iconutil", ["-c", "icns", set, "-o", path.join(ICONS, "icon.icns")]);
    rmSync(tmp, { recursive: true, force: true });
    console.log("icon: app/host/icons/icon.icns");
  } else console.log("icon: icon.icns needs macOS (iconutil): run this on a Mac to change it");
}
