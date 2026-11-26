import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  parseMacAx, parseWinUia, parseAtspi, parseWinRect, parseXdotoolShell,
  readTree, windowBounds, performAction, captureWindow, findNodes,
} from "../../src/adapters/ui/ax.js";
import { validateOverlayPart, computeRegion } from "../../src/adapters/ui/overlay.js";
import * as ui from "../../src/adapters/ui/index.js";

// Recorded shapes of what each platform script prints.
const MAC_AX = JSON.stringify({
  role: "AXWindow", title: "Notes", frame: { x: 100, y: 80, w: 800, h: 600 },
  children: [
    { role: "AXButton", title: "New Note", frame: { x: 120, y: 100, w: 90, h: 24 }, actions: ["AXPress"] },
    { role: "AXTextField", title: "Search", value: "old text", frame: { x: 300, y: 100, w: 200, h: 24 } },
  ],
});
const WIN_UIA = JSON.stringify({
  ControlType: "ControlType.Window", Name: "Notepad", BoundingRectangle: [0, 0, 640, 480],
  Children: [{ ControlType: "ControlType.Button", Name: "Save", BoundingRectangle: [10, 10, 60, 24], Patterns: ["Invoke"], Children: [] }],
});
const ATSPI = JSON.stringify({
  role: "frame", name: "gedit", extents: [0, 0, 700, 500],
  children: [{ role: "push button", name: "Open", extents: [5, 5, 50, 20], actions: ["click"], children: [] }],
});

test("parsers normalise each platform to one node shape with path ids", () => {
  const mac = parseMacAx(MAC_AX);
  assert.equal(mac.role, "window");
  assert.deepEqual(mac.bounds, { x: 100, y: 80, width: 800, height: 600 });
  assert.equal(mac.children[0].role, "button");
  assert.deepEqual(mac.children[0].actions, ["press"]);
  assert.equal(mac.children[1].value, "old text");
  assert.equal(mac.children[1].id, "[1]");
  assert.deepEqual(mac.children[1].path, [1]);
  const win = parseWinUia(WIN_UIA);
  assert.equal(win.role, "Window");
  assert.equal(win.children[0].role, "Button");
  assert.deepEqual(win.children[0].bounds, { x: 10, y: 10, width: 60, height: 24 });
  assert.equal(parseWinUia({ ControlType: "ButtonControlType" }).role, "Button", "older shape too");
  assert.equal(parseAtspi(ATSPI).children[0].name, "Open");
  assert.equal(parseMacAx("not json"), null);
  assert.deepEqual(parseWinRect("Left=10 Top=20 Right=110 Bottom=220"), { x: 10, y: 20, width: 100, height: 200 });
  assert.equal(parseWinRect("Left=0 Top=0 Right=0 Bottom=0"), null, "an empty rect is no window");
  assert.deepEqual(parseXdotoolShell("WINDOW=1\nX=5\nY=6\nWIDTH=300\nHEIGHT=200\n"), { x: 5, y: 6, width: 300, height: 200 });
});

test("findNodes: case-insensitive substring, no regex from user text", () => {
  const t = parseMacAx(MAC_AX);
  assert.equal(findNodes(t, "new note")[0].id, "[0]");
  assert.deepEqual(findNodes(t, "(", {}), [], "a stray regex character is just text");
  assert.equal(findNodes(t, "", { role: "textfield" })[0].name, "Search");
});

test("readTree / windowBounds per platform via an injected run; unavailable when the tool fails", async () => {
  const calls = [];
  const run = async (file, args) => { calls.push([file, args[0]]); return file === "osascript" ? (args[3] === "7" && args[2].includes("uiElements") ? MAC_AX : JSON.stringify({ x: 1, y: 2, w: 3, h: 4 })) : null; };
  const mac = await readTree({ pid: 7 }, { platform: "darwin", run });
  assert.equal(mac.ok, true);
  assert.equal(mac.source, "mac-system-events", "no helper needed: System Events through JXA");
  assert.deepEqual((await windowBounds({ pid: 7 }, { platform: "darwin", run })).bounds, { x: 1, y: 2, width: 3, height: 4 });
  const viaHelper = await readTree({ pid: 7 }, { platform: "darwin", helper: "/h", run: async f => (f === "/h" ? MAC_AX : null) });
  assert.equal(viaHelper.source, "mac-ax-helper");
  assert.equal((await readTree({ pid: 7 }, { platform: "win32", run: async () => "﻿" + WIN_UIA })).ok, true);
  const none = await readTree({ pid: 7 }, { platform: "linux", run: async () => null });
  assert.equal(none.ok, false);
  assert.equal(none.unavailable, true);
  assert.equal((await windowBounds({ pid: 7 }, { platform: "linux", run: async () => null })).ok, false);
});

test("performAction: succeeds only when the platform script says it did; never fakes it", async () => {
  const t = { pid: 7 };
  for (const platform of ["darwin", "win32", "linux"]) {
    assert.equal((await performAction(t, { kind: "press", path: [0] }, { platform, run: async () => "ok\n" })).ok, true, platform);
    assert.equal((await performAction(t, { kind: "press", path: [0] }, { platform, run: async () => "" })).ok, false, `${platform}: empty output is not success`);
    assert.equal((await performAction(t, { kind: "press", path: [9] }, { platform, run: async () => "no such element" })).ok, false);
    const r = await performAction(t, { kind: "press", path: [0] }, { platform, run: async () => null });
    assert.equal(r.ok, false);
    assert.equal(r.unavailable, true);
  }
  assert.match((await performAction(t, { kind: "scroll", path: [0] }, { run: async () => "ok" })).reason, /must be one of/);
  assert.match((await performAction(t, { kind: "press" }, { run: async () => "ok" })).reason, /path/);
  // the action and value reach the script as data, not code
  let seen;
  await performAction(t, { kind: "setValue", path: [1], value: "it's" }, { platform: "linux", run: async (f, a) => { seen = a; return "ok"; } });
  assert.deepEqual(JSON.parse(seen[seen.length - 1]), { kind: "setValue", path: [1], value: "it's" });
});

test("captureWindow: PNG from the platform tool, or a clear unavailable", async () => {
  const png = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
  const ok = await captureWindow({ pid: 7 }, { platform: "darwin", run: async f => (f === "osascript" ? JSON.stringify({ x: 0, y: 0, w: 10, h: 10 }) : ""), readFile: async () => png });
  assert.equal(ok.mime, "image/png");
  assert.equal(Buffer.from(ok.base64, "base64").subarray(0, 4).toString("hex"), "89504e47");
  const noWin = await captureWindow({ pid: 7 }, { platform: "linux", run: async () => null });
  assert.equal(noWin.ok, false);
  assert.match(noWin.reason, /X11/);
  const denied = await captureWindow({ pid: 7 }, { platform: "darwin", run: async f => (f === "osascript" ? JSON.stringify({ x: 0, y: 0, w: 10, h: 10 }) : null) });
  assert.match(denied.reason, /Screen Recording/);
});

test("validateOverlayPart + computeRegion", () => {
  assert.equal(validateOverlayPart({ kind: "ui", overlay: { elements: [{ type: "button", label: "Go" }] } }).ok, true);
  assert.equal(validateOverlayPart({ kind: "ui", overlay: { elements: [] } }).ok, false);
  assert.equal(validateOverlayPart({ kind: "ui", overlay: { anchor: "nope", elements: [{ type: "button" }] } }).ok, false);
  assert.equal(validateOverlayPart({ kind: "ui", overlay: { width: -1, elements: [{ type: "button" }] } }).ok, false);
  const bounds = { x: 100, y: 100, width: 800, height: 600 };
  assert.deepEqual(computeRegion(bounds, { anchor: "fill" }), bounds);
  assert.deepEqual(computeRegion(bounds, { anchor: "bottom", width: 360, height: 48 }), { x: 320, y: 640, width: 360, height: 48 });
  const tiny = computeRegion({ x: 0, y: 0, width: 10, height: 10 }, { anchor: "bottom" });
  assert.ok(tiny.width >= 0 && tiny.height >= 0, "never a negative size");
});

// A real process of ours, so the ownership gate's live check passes.
async function withChild(fn) {
  const child = spawn(process.execPath, ["-e", "setTimeout(()=>{},10000)"], { stdio: "ignore" });
  try { return await fn({ id: "app", name: "Notes", pid: child.pid, platform: "darwin", owner: { isCurrentUser: true } }); }
  finally { child.kill(); }
}

test("ui adapter: overlay emits bounds + region, follows the window, and revert hides it", () => withChild(async target => {
  let b = { x: 0, y: 0, w: 400, h: 300 };
  let push = null, unsubscribed = false;
  const session = await ui.attach(target, {
    platform: "darwin", helper: "/h",
    run: async (f, a) => (a[0] === "bounds" ? JSON.stringify(b) : MAC_AX),
    subscribe: fn => { push = fn; return () => { unsubscribed = true; }; },
  });
  const events = [];
  session.on("overlay", e => events.push(e));
  const { handle } = await session.apply({ kind: "ui", overlay: { anchor: "bottom", elements: [{ type: "button", label: "Summarize" }] } });
  assert.equal(events.length, 1);
  assert.equal(events[0].visible, true);
  assert.deepEqual(events[0].bounds, { x: 0, y: 0, width: 400, height: 300 });
  assert.ok(events[0].region);
  push(); await new Promise(r => setTimeout(r, 10));
  assert.equal(events.length, 1, "no re-emit when the window didn't move");
  b = { x: 50, y: 0, w: 400, h: 300 };
  push(); await new Promise(r => setTimeout(r, 10));
  assert.equal(events.length, 2, "re-emits when the window moves");
  assert.equal(events[1].bounds.x, 50);
  assert.equal(await session.revert({ adapter: "ui", id: handle.id }), true, "a handle that went through JSON still reverts");
  assert.deepEqual(events.at(-1), { id: handle.id, visible: false });
  assert.equal(unsubscribed, true, "window-follow source released when no overlay is left");
  await session.detach();
}));

test("ui adapter: tree, find, and depth via the same platform path", () => withChild(async target => {
  const session = await ui.attach(target, { platform: "darwin", helper: "/h", run: async () => MAC_AX });
  const tree = await session.inspect({ what: "tree" });
  assert.equal(tree.ok, true);
  assert.equal(tree.tree.children.length, 2);
  assert.deepEqual((await session.inspect({ what: "tree", depth: 1 })).tree.children, []);
  assert.equal((await session.inspect({ what: "find", text: "New Note" })).matches.length, 1);
  assert.equal((await session.inspect({ what: "tree", query: "search" })).matches[0].id, "[1]");
  await session.detach();
}));

test("ui adapter: automation by element id or selector; setValue reverts to the old value; press is one-shot", () => withChild(async target => {
  const acts = [];
  const run = async (f, a) => { if (a[0] === "act") { acts.push(JSON.parse(a[2])); return "ok"; } return MAC_AX; };
  const session = await ui.attach(target, { platform: "darwin", helper: "/h", run });
  const press = await session.apply({ kind: "ui", automation: { action: "press", element: "[0]" } });
  assert.deepEqual(acts[0], { kind: "press", path: [0], value: null });
  assert.equal(press.handle.oneShot, true);
  assert.equal(await session.revert(press.handle), true);
  assert.equal(acts.length, 1, "reverting a press does nothing");

  const set = await session.apply({ kind: "ui", automation: { kind: "setValue", selector: "Search", value: "new" } });
  assert.deepEqual(acts[1], { kind: "setValue", path: [1], value: "new" });
  assert.equal(await session.revert(set.handle), true);
  assert.deepEqual(acts[2], { kind: "setValue", path: [1], value: "old text" }, "revert restores the previous value");

  await assert.rejects(session.apply({ kind: "ui", automation: { kind: "press", selector: "Nope" } }), /no element matching/);
  const failing = await ui.attach(target, { platform: "darwin", helper: "/h", run: async (f, a) => (a[0] === "act" ? null : MAC_AX) });
  await assert.rejects(failing.apply({ kind: "ui", automation: { kind: "press", path: [0] } }), e => e.code === "unavailable");
  await failing.detach();
  await session.detach();
}));

test("ui adapter: screenshot rejects with code 'unavailable' when it can't be taken", () => withChild(async target => {
  const session = await ui.attach(target, { platform: "linux", run: async () => null });
  await assert.rejects(session.inspect({ what: "screenshot" }), e => e.code === "unavailable" && /X11/.test(e.message));
  await session.detach();
}));

test("ui adapter: probe and attach are gated on ownership", async () => {
  await withChild(async target => assert.equal((await ui.probe(target)).ok, true));
  const exited = spawn(process.execPath, ["-e", "0"], { stdio: "ignore" });
  await new Promise(r => exited.once("exit", r));
  if (process.platform !== "win32") {
    assert.equal((await ui.probe({ pid: exited.pid, owner: { isCurrentUser: true } })).ok, false);
    await assert.rejects(ui.attach({ pid: exited.pid, owner: { isCurrentUser: true } }), /refused/);
  }
});
