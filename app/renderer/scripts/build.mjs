#!/usr/bin/env node
// Builds the overlay and the Morse window into app/ui, one page at a time (so
// each is a single script and stylesheet), then keeps only the files the
// shell serves (three per page), and copies in the sandboxed frame (frame/:
// two files, no build). Run from app/: `bun run build:ui` (fetches the kit first).
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, "..");
const OUT = path.join(ROOT, "..", "ui");
const PAGES = ["overlay", "settings", "parts"];
// The frame added code runs in (app/host/src/scheme.rs FRAME_CSP): plain files, copied as they are.
const FRAME = ["frame.html", "frame.js"];
const SERVED = new Set([...PAGES.flatMap((p) => [`${p}.html`, `${p}.js`, `${p}.css`]), ...FRAME]);

rmSync(OUT, { recursive: true, force: true });
const vite = path.join(ROOT, "node_modules", "vite", "bin", "vite.js");
for (const page of PAGES) {
  execFileSync(process.execPath, [vite, "build", "--logLevel", "warn"], { cwd: ROOT, stdio: "inherit", env: { ...process.env, MORSE_PAGE: page } });
}
// The kit's stylesheet names the sky's pictures; Morse shows no sky, so Vite's
// copies of them are dropped (nothing asks for them, and the shell wouldn't serve them).
for (const f of readdirSync(OUT)) if (!SERVED.has(f)) rmSync(path.join(OUT, f), { recursive: true, force: true });
for (const f of FRAME) copyFileSync(path.join(ROOT, "frame", f), path.join(OUT, f));
// Electron 33's Chromium (130) crashed a renderer on a keyframe whose `scale`
// is a calc() (the kit's ui-menu-in/out, a popup's and a problem card's
// arrival). The same scale as a transform draws the same and doesn't crash.
// Electron 45 (Chromium 156) no longer needs it; see app/README.md.
for (const page of PAGES) {
  const file = path.join(OUT, `${page}.css`);
  const css = readFileSync(file, "utf8");
  writeFileSync(file, safeKeyframes(css));
}
function safeKeyframes(css) {
  return css.replace(/@keyframes[^{]*\{(?:[^{}]*\{[^{}]*\})*[^{}]*\}/g, (block) => {
    let out = "", i = 0;
    for (;;) {
      const at = block.indexOf("scale:calc(", i);
      if (at < 0) return out + block.slice(i);
      let depth = 0, j = at + "scale:".length;
      for (; j < block.length; j++) { if (block[j] === "(") depth++; else if (block[j] === ")" && --depth === 0) break; }
      out += block.slice(i, at) + `transform:scale(${block.slice(at + "scale:".length, j + 1)})`;
      i = j + 1;
    }
  });
}

for (const f of SERVED) {
  if (!existsSync(path.join(OUT, f))) { console.error(`build: ${f} is missing`); process.exit(1); }
  console.log(`  ui/${f}  ${(statSync(path.join(OUT, f)).size / 1024).toFixed(0)} kB`);
}
