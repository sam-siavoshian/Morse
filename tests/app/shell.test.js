import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { overlayBoundsFor } from "../../app/shell.js";

const UI = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "app", "ui");

test("overlayBoundsFor covers the target window when its bounds are known", () => {
  const b = { x: 100, y: 80, width: 1200, height: 800 };
  const display = { id: 1, workArea: { x: 0, y: 0, width: 1920, height: 1080 } };
  const electron = { screen: { getDisplayMatching: () => display, getPrimaryDisplay: () => display } };
  const r = overlayBoundsFor(electron, { bounds: b });
  assert.deepEqual(r.bounds, b);
  assert.equal(r.display, display);
});

test("overlayBoundsFor falls back to the primary work area with no bounds", () => {
  const display = { id: 1, workArea: { x: 0, y: 0, width: 1920, height: 1080 } };
  const electron = { screen: { getDisplayMatching: () => display, getPrimaryDisplay: () => display } };
  const r = overlayBoundsFor(electron, null);
  assert.deepEqual(r.bounds, display.workArea);
});

test("the overlay renders every state and is accessible", async () => {
  const js = await fs.readFile(path.join(UI, "overlay.js"), "utf8");
  for (const fn of ["renderBar", "renderWorking", "renderQuestion", "renderPermission", "renderPreview", "renderError", "renderMods"])
    assert.match(js, new RegExp(`function ${fn}\\b`), `has ${fn}`);
  // Keep / Change it / Undo on a preview.
  assert.match(js, /morse:keep/); assert.match(js, /morse:undo/);
  // Esc closes; reduced motion + forced colors handled in CSS.
  assert.match(js, /Escape/);
  const css = await fs.readFile(path.join(UI, "overlay.css"), "utf8");
  assert.match(css, /prefers-reduced-motion/);
  assert.match(css, /forced-colors/);
  const html = await fs.readFile(path.join(UI, "overlay.html"), "utf8");
  assert.match(html, /role="dialog"/);
  assert.match(html, /aria-live/);
});

test("the overlay speaks plain words — no internal mechanism terms", async () => {
  const text = (await Promise.all(["overlay.js", "overlay.html", "settings.js", "settings.html"]
    .map((f) => fs.readFile(path.join(UI, f), "utf8")))).join("\n");
  // The product rule: never show CDP/attach/inject/hook/connect to the person.
  for (const word of [/\bCDP\b/, /\binject/i, /\bhook\b/i]) assert.ok(!word.test(text), `UI copy avoids ${word}`);
});

test("the preload bridge only exposes the agreed channels", async () => {
  const pre = await fs.readFile(path.join(UI, "..", "preload.cjs"), "utf8");
  // No general ipcRenderer escape hatch is exposed.
  assert.ok(!/exposeInMainWorld\([^)]*ipcRenderer\b/.test(pre));
  assert.match(pre, /FROM_MAIN/); assert.match(pre, /TO_MAIN/);
});
