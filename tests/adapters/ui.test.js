import { test } from "node:test";
import assert from "node:assert/strict";
import { parseMacAx, parseWinUia, parseAtspi, parseWinRect, parseXdotoolShell, readTree, windowBounds, performAction } from "../../src/adapters/ui/ax.js";
import { validateOverlayPart, computeRegion, overlayPayload } from "../../src/adapters/ui/overlay.js";
import * as ui from "../../src/adapters/ui/index.js";

// Recorded fixtures stand in for the platform helpers (which can't run on Linux CI).
const MAC_AX_FIXTURE = JSON.stringify({
  role: "AXWindow", AXTitle: "Notes", AXFrame: { x: 100, y: 80, w: 800, h: 600 },
  children: [{ role: "AXButton", AXTitle: "New Note", AXFrame: [120, 100, 90, 24], AXActions: ["AXPress"] }],
});
const WIN_UIA_FIXTURE = JSON.stringify({
  ControlType: "WindowControlType", Name: "Notepad", BoundingRectangle: [0, 0, 640, 480],
  Children: [{ ControlType: "ButtonControlType", Name: "Save", BoundingRectangle: [10, 10, 60, 24], Patterns: ["Invoke"] }],
});
const ATSPI_FIXTURE = JSON.stringify({
  role: "frame", name: "gedit", extents: [0, 0, 700, 500],
  children: [{ role: "push button", name: "Open", extents: [5, 5, 50, 20], actions: ["click"] }],
});

test("parseMacAx: normalises AX roles/frames", () => {
  const t = parseMacAx(MAC_AX_FIXTURE);
  assert.equal(t.role, "window");
  assert.equal(t.name, "Notes");
  assert.deepEqual(t.bounds, { x: 100, y: 80, width: 800, height: 600 });
  assert.equal(t.children[0].role, "button");
  assert.deepEqual(t.children[0].bounds, { x: 120, y: 100, width: 90, height: 24 });
  assert.deepEqual(t.children[0].path, [0]);
});

test("parseWinUia: normalises control types/rectangles", () => {
  const t = parseWinUia(WIN_UIA_FIXTURE);
  assert.equal(t.role, "Window");
  assert.equal(t.children[0].role, "Button");
  assert.deepEqual(t.children[0].bounds, { x: 10, y: 10, width: 60, height: 24 });
});

test("parseAtspi: normalises role/extents", () => {
  const t = parseAtspi(ATSPI_FIXTURE);
  assert.equal(t.role, "frame");
  assert.equal(t.children[0].name, "Open");
});

test("window-bounds parsers", () => {
  assert.deepEqual(parseWinRect("Left=10 Top=20 Right=110 Bottom=220"), { x: 10, y: 20, width: 100, height: 200 });
  assert.deepEqual(parseXdotoolShell("X=5\nY=6\nWIDTH=300\nHEIGHT=200\n"), { x: 5, y: 6, width: 300, height: 200 });
});

test("readTree against fixtures via injected run (mac + win)", () => {
  const mac = readTree({ pid: 1, platform: "darwin" }, { platform: "darwin", helper: "picker", run: () => MAC_AX_FIXTURE });
  assert.equal(mac.ok, true);
  assert.equal(mac.source, "mac-ax-helper");
  const win = readTree({ pid: 1, platform: "win32" }, { platform: "win32", run: () => WIN_UIA_FIXTURE });
  assert.equal(win.ok, true);
});

test("readTree reports unverified where the helper can't run", () => {
  const r = readTree({ pid: 1, platform: "darwin" }, { platform: "darwin", helper: null, run: () => null });
  assert.equal(r.ok, false);
  assert.equal(r.unverified, true);
});

test("validateOverlayPart + computeRegion", () => {
  assert.equal(validateOverlayPart({ kind: "ui", overlay: { elements: [{ type: "button", label: "Go" }] } }).ok, true);
  assert.equal(validateOverlayPart({ kind: "ui", overlay: { elements: [] } }).ok, false);
  assert.equal(validateOverlayPart({ kind: "ui", overlay: { anchor: "nope", elements: [{ type: "button" }] } }).ok, false);
  const bounds = { x: 100, y: 100, width: 800, height: 600 };
  const fill = computeRegion(bounds, { anchor: "fill" });
  assert.deepEqual(fill, { x: 100, y: 100, width: 800, height: 600 });
  const bottom = computeRegion(bounds, { anchor: "bottom", width: 360, height: 48 });
  assert.equal(bottom.width, 360);
  assert.ok(bottom.y > 600);
});

test("ui adapter: overlay part emits bounds + region and is revertible", async () => {
  const target = { id: "app", name: "Notes", pid: 10, platform: "darwin", owner: { isCurrentUser: true } };
  const events = [];
  // inject a helper run that returns bounds JSON
  const session = await ui.attach(target, { helper: "picker", run: (f, a) => a[0] === "bounds" ? JSON.stringify({ x: 0, y: 0, w: 400, h: 300 }) : MAC_AX_FIXTURE, pollMs: 100000 });
  session.on("overlay", e => events.push(e));
  const { handle } = await session.apply({ kind: "ui", overlay: { anchor: "bottom", elements: [{ type: "button", label: "Summarize" }] } });
  assert.ok(events.length >= 1, "overlay emitted");
  assert.equal(events[0].visible, true);
  assert.ok(events[0].bounds && events[0].region, "carries window bounds + computed region");
  await session.revert(handle);
  assert.equal(events[events.length - 1].visible, false, "revert hides the overlay");
  await session.detach();
});

test("ui adapter: inspect tree + find via injected helper", async () => {
  const target = { id: "app", name: "Notes", pid: 10, platform: "darwin", owner: { isCurrentUser: true } };
  const session = await ui.attach(target, { helper: "picker", run: () => MAC_AX_FIXTURE });
  const tree = await session.inspect({ what: "tree" });
  assert.equal(tree.ok, true);
  const found = await session.inspect({ what: "find", text: "New Note" });
  assert.equal(found.matches.length, 1);
  await session.detach();
});

test("ui adapter: probe is the universal fallback for owned processes", async () => {
  assert.equal((await ui.probe({ pid: 1, owner: { isCurrentUser: true } })).ok, true);
  assert.equal((await ui.probe({ pid: 1, owner: { isCurrentUser: false, uid: 7 } })).ok, false);
});
