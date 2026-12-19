// The parts layer (app/parts.js): where a mod's overlay parts go on screen,
// the window shape that leaves the app its clicks, and the click path back to
// the service. The Electron window is a stand-in; the drawing itself is the
// parts page (tests/app/renderer.test.js) and the real thing over Chromium
// (app/parts-demo.mjs).

import { test } from "node:test";
import assert from "node:assert/strict";
import { layoutParts, shapeFrom, toDip, createPartsLayer, PARTS_PAD } from "../../app/parts.js";

const overlay = { elements: [{ type: "button", key: "go", label: "Go" }] };
const part = (id, region, extra = {}) => ({ id, visible: true, targetId: "chromium", pid: 7, overlay, bounds: { x: 0, y: 0, width: 1200, height: 800 }, region, ...extra });

test("layoutParts: one window around the parts (not the whole app), each part placed inside it", () => {
  const l = layoutParts([part("a", { x: 900, y: 700, width: 200, height: 48 }), part("b", { x: 100, y: 100, width: 300, height: 120 })]);
  assert.deepEqual(l.bounds, { x: 100 - PARTS_PAD, y: 100 - PARTS_PAD, width: 1000 + PARTS_PAD * 2, height: 648 + PARTS_PAD * 2 });
  assert.deepEqual(l.parts.map((p) => [p.id, p.rect]), [
    ["a", { x: 800 + PARTS_PAD, y: 600 + PARTS_PAD, width: 200, height: 48 }],
    ["b", { x: PARTS_PAD, y: PARTS_PAD, width: 300, height: 120 }],
  ]);
  assert.equal(l.shape.length, 2, "shaped to the parts: the gap between them is the app's");
  assert.deepEqual(l.shape[1], { x: 0, y: 0, width: 300 + PARTS_PAD * 2, height: 120 + PARTS_PAD * 2 });
});

test("layoutParts: nothing to draw while the app's window is gone, minimised or behind another app", () => {
  assert.equal(layoutParts([part("a", null, { bounds: null })]), null);
  assert.equal(layoutParts([part("a", { x: 0, y: 0, width: 10, height: 10 }, { frontmost: false })]), null);
  assert.ok(layoutParts([part("a", { x: 0, y: 0, width: 10, height: 10 }, { frontmost: true })]));
  assert.ok(layoutParts([part("a", { x: 0, y: 0, width: 10, height: 10 })]), "no frontmost (macOS, Windows): drawn");
  assert.equal(layoutParts([part("a", { x: 0, y: 0, width: 10, height: 10 }, { visible: false })]), null);
});

test("toDip: X11 pixels by the display's scale; macOS as is; Windows through Electron", () => {
  const screen = { getAllDisplays: () => [{ scaleFactor: 2, bounds: { x: 0, y: 0, width: 1440, height: 900 } }], screenToDipRect: (_w, r) => ({ ...r, x: r.x / 1.5 }) };
  assert.deepEqual(toDip(screen, { x: 200, y: 100, width: 400, height: 80 }, "linux"), { x: 100, y: 50, width: 200, height: 40 });
  assert.deepEqual(toDip(screen, { x: 200, y: 100, width: 400, height: 80 }, "darwin"), { x: 200, y: 100, width: 400, height: 80 });
  assert.equal(toDip(screen, { x: 300, y: 0, width: 1, height: 1 }, "win32").x, 200);
});

test("shapeFrom: whole pixels with room for the shadow, inside the window, nonsense dropped", () => {
  const s = shapeFrom([{ x: 20.4, y: 30.6, width: 100.2, height: 40 }, { x: "a" }, { x: 0, y: 0, width: 0, height: 5 }, null], { width: 200, height: 60 }, 8);
  assert.deepEqual(s, [{ x: 12, y: 22, width: 117, height: 38 }]);
});

// A stand-in for BrowserWindow (app/host/electron.js) that records what is done to it.
function fakeElectron() {
  const made = [];
  class BrowserWindow {
    constructor(opts) { this.opts = opts; this.calls = []; this.visible = false; this.destroyed = false; this.sent = []; this.bounds = null;
      const handlers = {};
      this.webContents = { once: (ev, fn) => { handlers[ev] = fn; }, send: (c, p) => this.sent.push([c, p]) };
      this._load = () => handlers["did-finish-load"]?.();
      made.push(this); }
    setAlwaysOnTop(...a) { this.calls.push(["top", ...a]); } setVisibleOnAllWorkspaces() {}
    on() {} loadURL(u) { this.url = u; setImmediate(() => this._load()); }
    setBounds(b) { this.bounds = b; } getBounds() { return this.bounds; } setShape(s) { this.shape = s; }
    isVisible() { return this.visible; } showInactive() { this.visible = true; } hide() { this.visible = false; }
    isDestroyed() { return this.destroyed; } destroy() { this.destroyed = true; }
  }
  return { BrowserWindow, made, screen: { getAllDisplays: () => [] } };
}

test("the parts layer: a window per app window that never takes the keyboard, shaped, following, and clicks routed", async () => {
  const e = fakeElectron();
  const clicks = [];
  const layer = createPartsLayer({ ...e, url: "morse-app://ui/parts.html", platform: "linux",
    onClick: async (c) => { clicks.push(c); return c.key === "go" ? { ok: true, ran: 1 } : { ok: false, error: "no element" }; } });
  layer.update(part("a", { x: 900, y: 700, width: 200, height: 48 }));
  assert.equal(e.made.length, 1);
  const w = e.made[0];
  assert.equal(w.opts.focusable, false, "the app keeps the keyboard");
  assert.equal(w.opts.transparent, true);
  assert.equal(w.opts.webPreferences, undefined, "nothing of Electron's: its page gets only the window.morse bridge (tests/app/inject.test.js)");
  assert.equal(w.url, "morse-app://ui/parts.html");
  assert.ok(w.visible);
  assert.deepEqual(w.bounds, { x: 900 - PARTS_PAD, y: 700 - PARTS_PAD, width: 200 + PARTS_PAD * 2, height: 48 + PARTS_PAD * 2 });
  assert.ok(w.shape?.length === 1);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(w.sent.at(-1), ["morse:parts", { parts: [{ id: "a", overlay, rect: { x: PARTS_PAD, y: PARTS_PAD, width: 200, height: 48 } }] }]);

  // The app's window moved: the part follows.
  layer.update(part("a", { x: 950, y: 650, width: 200, height: 48 }));
  assert.equal(w.bounds.x, 950 - PARTS_PAD);
  // Another app came in front: hidden, and its clicks are refused meanwhile.
  layer.update(part("a", { x: 950, y: 650, width: 200, height: 48 }, { frontmost: false }));
  assert.equal(w.visible, false);
  await layer.click(w.webContents, { id: "a", key: "go" });
  assert.equal(clicks.length, 0);
  layer.update(part("a", { x: 950, y: 650, width: 200, height: 48 }, { frontmost: true }));
  assert.equal(w.visible, true);

  // Clicks: only from that window, only for its parts; the result goes back to it.
  await layer.click(w.webContents, { id: "a", key: "go" });
  assert.deepEqual(clicks, [{ id: "a", key: "go" }]);
  assert.deepEqual(w.sent.at(-1), ["parts:result", { id: "a", key: "go", ok: true }]);
  await layer.click(w.webContents, { id: "a", key: "nope" });
  assert.deepEqual(w.sent.at(-1), ["parts:result", { id: "a", key: "nope", ok: false, error: "no element" }]);
  await layer.click({ other: true }, { id: "a", key: "go" });
  await layer.click(w.webContents, { id: "someone-else", key: "go" });
  assert.equal(clicks.length, 2, "other senders and other parts are ignored");

  // The page reports what it drew: the shape tightens to it.
  layer.shape(w.webContents, { rects: [{ x: 40, y: 12, width: 120, height: 40 }] });
  assert.deepEqual(w.shape, [{ x: 40 - PARTS_PAD, y: 0, width: 120 + PARTS_PAD * 2, height: 40 + PARTS_PAD * 2 }]);

  // A part of another app gets its own window; reverting the last part removes the window.
  layer.update({ ...part("b", { x: 0, y: 0, width: 100, height: 40 }), targetId: "galculator", pid: 9 });
  assert.equal(e.made.length, 2);
  layer.update({ id: "a", visible: false });
  assert.equal(w.destroyed, true);
  layer.reset([]);
  assert.equal(e.made[1].destroyed, true, "reset to nothing on screen clears every window");
});

test("dragging a part: it follows the OS pointer (not the page), stays in the app's window, and the spot goes to the service", async () => {
  const e = fakeElectron();
  const adjusts = [];
  let pointer = { x: 500, y: 300 }, tick = null, stopped = 0, clock = 0;
  const layer = createPartsLayer({ ...e, url: "u", platform: "darwin", log: () => {},
    onClick: async () => ({ ok: true }), onAdjust: async (c) => { adjusts.push(c); },
    cursor: () => pointer, every: (fn) => { tick = fn; return () => { stopped++; tick = null; }; }, now: () => clock });
  const p = { ...part("a", { x: 900, y: 100, width: 200, height: 48 }), overlay: { ...overlay, offset: { x: -10, y: 0 } } };
  layer.update(p);
  const w = e.made[0];
  const settle = () => new Promise((r) => setImmediate(r));

  // A press that doesn't move is a click, not a drag: nothing is sent.
  layer.drag(w.webContents, { id: "a", phase: "start" });
  assert.equal(layer.dragging, "a");
  pointer = { x: 501, y: 301 }; tick();
  layer.drag(w.webContents, { id: "a", phase: "end" });
  await settle();
  assert.equal(adjusts.length, 0);
  assert.equal(stopped, 1, "the pointer is no longer read");

  // A real drag: the part follows; past the window's edge it stops there.
  // (Each step waits for the pointer, which comes from the host.)
  pointer = { x: 500, y: 300 };
  layer.drag(w.webContents, { id: "a", phase: "start" });
  pointer = { x: 300, y: 420 }; await tick();
  assert.equal(w.bounds.x, 700 - PARTS_PAD, "moved with the pointer");
  assert.equal(w.bounds.y, 220 - PARTS_PAD);
  pointer = { x: 2000, y: 420 }; await tick();
  assert.equal(w.bounds.x, 1000 - PARTS_PAD, "kept inside the app's window (1200 wide)");
  pointer = { x: 450, y: 350 };
  layer.drag(w.webContents, { id: "a", phase: "end" });
  await settle();
  assert.deepEqual(adjusts, [{ id: "a", offset: { x: -60, y: 50 } }], "the offset from its anchor's spot, where it was let go");
  assert.equal(layer.dragging, null);

  // Only the window that draws the part can start a drag, only for its parts; junk is ignored.
  layer.drag({ other: true }, { id: "a", phase: "start" });
  layer.drag(w.webContents, { id: "someone-else", phase: "start" });
  layer.drag(w.webContents, { id: 5, phase: "start" });
  layer.drag(w.webContents, { id: "a", phase: "fly" });
  assert.equal(layer.dragging, null);

  // A drag the page never ends stops by itself, and saves nothing.
  layer.drag(w.webContents, { id: "a", phase: "start" });
  pointer = { x: 600, y: 300 }; tick();
  clock = 61_000; tick();
  assert.equal(layer.dragging, null);
  await settle();
  assert.equal(adjusts.length, 1);
});

test("a countdown's new length: only for a part that window draws, only a sane number of seconds", async () => {
  const e = fakeElectron();
  const adjusts = [];
  const layer = createPartsLayer({ ...e, url: "u", platform: "linux", onClick: async () => ({ ok: true }), onAdjust: async (c) => { adjusts.push(c); } });
  layer.update(part("a", { x: 0, y: 0, width: 200, height: 48 }));
  const w = e.made[0];
  await layer.set(w.webContents, { id: "a", key: "tea", seconds: 420 });
  for (const bad of [{ id: "a", key: "tea", seconds: 0 }, { id: "a", key: "tea", seconds: 86401 }, { id: "a", key: "tea", seconds: 1.5 }, { id: "a", key: "", seconds: 60 },
    { id: "a", key: "x".repeat(201), seconds: 60 }, { id: "b", key: "tea", seconds: 60 }, { id: "a", seconds: 60 }]) await layer.set(w.webContents, bad);
  await layer.set({ other: true }, { id: "a", key: "tea", seconds: 60 });
  assert.deepEqual(adjusts, [{ id: "a", timer: { key: "tea", seconds: 420 } }]);
});

test("toScreenDelta: a pointer move in DIPs to the units window bounds are in", async () => {
  const { toScreenDelta } = await import("../../app/parts.js");
  assert.deepEqual(toScreenDelta({}, { x: 0, y: 0 }, { x: 10, y: -4 }, "darwin"), { x: 10, y: -4 });
  assert.deepEqual(toScreenDelta({ getDisplayNearestPoint: () => ({ scaleFactor: 2 }) }, { x: 0, y: 0 }, { x: 10, y: -4 }, "linux"), { x: 20, y: -8 });
  assert.deepEqual(toScreenDelta({ dipToScreenPoint: (p) => ({ x: p.x * 1.5, y: p.y * 1.5 }) }, { x: 100, y: 100 }, { x: 10, y: 10 }, "win32"), { x: 15, y: 15 });
});

test("dragging with the pointer read from the host: steps one at a time, the spot where it was let go, a failed read saves where it was", async () => {
  const e = fakeElectron();
  const adjusts = [], reads = [];
  let tick = null;
  // Each read answers when the test says, as the host would over its pipe.
  const cursor = () => new Promise((resolve, reject) => reads.push({ resolve, reject }));
  const layer = createPartsLayer({ ...e, url: "u", platform: "darwin", log: () => {},
    onClick: async () => ({ ok: true }), onAdjust: async (c) => { adjusts.push(c); }, cursor, every: (fn) => { tick = fn; return () => { tick = null; }; } });
  layer.update(part("a", { x: 900, y: 100, width: 200, height: 48 }));
  const w = e.made[0];
  const settle = () => new Promise((r) => setImmediate(r));

  layer.drag(w.webContents, { id: "a", phase: "start" });
  reads.shift().resolve({ x: 500, y: 300 });             // where the press was
  const step = tick();
  assert.equal(tick(), step, "a step waiting for the pointer: the next tick adds no read");
  assert.equal(reads.length, 1);
  reads.shift().resolve({ x: 400, y: 300 });
  await step;
  assert.equal(w.bounds.x, 800 - PARTS_PAD, "moved with the pointer");
  // Let go while a step is still waiting: the spot is where the pointer was let go, after that step.
  const late = tick();
  layer.drag(w.webContents, { id: "a", phase: "end" });
  assert.equal(reads.length, 2);
  reads[1].resolve({ x: 350, y: 300 });                 // the let-go read answers first
  reads[0].resolve({ x: 380, y: 300 });
  reads.length = 0;
  await late; await settle(); await settle();
  assert.deepEqual(adjusts, [{ id: "a", offset: { x: -150, y: 0 } }]);
  assert.equal(layer.dragging, null);
  assert.equal(tick, null, "the pointer is no longer read");

  // A read that fails: the part stays where the last step put it, and that is what's saved.
  layer.drag(w.webContents, { id: "a", phase: "start" });
  reads.shift().resolve({ x: 0, y: 0 });
  const s2 = tick();
  reads.shift().resolve({ x: 0, y: 40 });
  await s2;
  layer.drag(w.webContents, { id: "a", phase: "end" });
  reads.shift().reject(new Error("the host went away"));
  await settle(); await settle();
  assert.deepEqual(adjusts.at(-1), { id: "a", offset: { x: -150, y: 40 } });
  assert.equal(layer.dragging, null);

  // The press itself can't be read: no drag.
  layer.drag(w.webContents, { id: "a", phase: "start" });
  reads.shift().reject(new Error("the host went away"));
  await settle();
  assert.equal(layer.dragging, null);
  assert.equal(adjusts.length, 2);
});

test("Show me: the parts named pulse in the window that draws them; others are skipped", () => {
  const e = fakeElectron();
  const layer = createPartsLayer({ ...e, url: "u", platform: "linux", onClick: async () => ({ ok: true }) });
  layer.update(part("a", { x: 0, y: 0, width: 200, height: 48 }));
  layer.update(part("b", { x: 0, y: 0, width: 200, height: 48 }, { pid: 8 }));
  assert.equal(e.made.length, 2, "two app windows, two parts windows");
  layer.pulse(["a", "gone", 5]);
  const pulses = (w) => w.sent.filter(([c]) => c === "parts:pulse").map(([, p]) => p);
  assert.deepEqual(pulses(e.made[0]), [{ ids: ["a"] }]);
  assert.deepEqual(pulses(e.made[1]), [], "the other app's window isn't touched");
  layer.pulse(null);
  assert.deepEqual(pulses(e.made[0]), [{ ids: ["a"] }]);
});
