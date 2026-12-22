import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  parseMacAx, parseWinUia, parseAtspi, parseWinRect, parseXdotoolShell,
  readTree, windowBounds, performAction, captureWindow, findNodes, x11Window, atspiPython, linuxReadiness,
} from "../../src/adapters/ui/ax.js";
import { validateOverlayPart, computeRegion, normaliseOverlay, elementByKey, amendOverlayPart, cleanOffset } from "../../src/adapters/ui/overlay.js";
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

test("findNodes: case-insensitive substring, or a regex as ui_tree's `text` says", () => {
  const t = parseMacAx(MAC_AX);
  assert.equal(findNodes(t, "new note")[0].id, "[0]");
  assert.deepEqual(findNodes(t, "(", {}), [], "a stray regex character is just text");
  // Seen for real: agents asked for "^7$" (a calculator key) and "History|Total" and got nothing.
  assert.equal(findNodes(t, "^new note$")[0].id, "[0]", "anchored per field");
  assert.deepEqual(findNodes(t, "^note$"), [], "anchors hold");
  assert.ok(findNodes(t, "xyz|new n").some((h) => h.id === "[0]"), "alternation");
  assert.equal(findNodes(t, "", { role: "textfield" })[0].name, "Search");
});

// Real failure (ChatGPT, 2.1.24): the app's first accessibility window was its
// floating pet, 1138x1867 at (-509,-754), and its main window wasn't in the
// list at all, so a button Morse added there was drawn above the screen.
test("macOS windowBounds takes the app's front window on screen, not its first accessibility window", async () => {
  const run = async () => JSON.stringify({ ax: { x: -509, y: -754, w: 1138, h: 1867 }, screen: { x: 0, y: 33, w: 1512, h: 861 } });
  assert.deepEqual((await windowBounds({ pid: 7 }, { platform: "darwin", run })).bounds, { x: 0, y: 33, width: 1512, height: 861 });
  // A hidden app has nothing on screen: its accessibility window still counts.
  const hidden = async () => JSON.stringify({ ax: { x: 5, y: 6, w: 700, h: 500 }, screen: null });
  assert.deepEqual((await windowBounds({ pid: 7 }, { platform: "darwin", run: hidden })).bounds, { x: 5, y: 6, width: 700, height: 500 });
  const none = async () => JSON.stringify({ ax: null, screen: null });
  assert.equal((await windowBounds({ pid: 7 }, { platform: "darwin", run: none })).ok, false);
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

// A run whose python3 has pyatspi; everything else answers `answer(file, args)`.
const withPy = (answer) => async (f, a) => (a?.[2]?.startsWith?.("import pyatspi") ? "pyatspi ok\n" : answer(f, a));

test("performAction: succeeds only when the platform script says it did; never fakes it", async () => {
  const t = { pid: 7 };
  for (const platform of ["darwin", "win32", "linux"]) {
    assert.equal((await performAction(t, { kind: "press", path: [0] }, { platform, run: withPy(async () => "ok\n") })).ok, true, platform);
    assert.equal((await performAction(t, { kind: "press", path: [0] }, { platform, run: withPy(async () => "") })).ok, false, `${platform}: empty output is not success`);
    assert.equal((await performAction(t, { kind: "press", path: [9] }, { platform, run: withPy(async () => "no such element") })).ok, false);
    const r = await performAction(t, { kind: "press", path: [0] }, { platform, run: async () => null });
    assert.equal(r.ok, false);
    assert.equal(r.unavailable, true);
  }
  assert.match((await performAction(t, { kind: "scroll", path: [0] }, { run: async () => "ok" })).reason, /must be one of/);
  assert.match((await performAction(t, { kind: "press" }, { run: async () => "ok" })).reason, /path/);
  // the action and value reach the script as data, not code
  let seen;
  await performAction(t, { kind: "setValue", path: [1], value: "it's" }, { platform: "linux", run: withPy(async (f, a) => { seen = a; return "ok"; }) });
  assert.deepEqual(JSON.parse(seen[seen.length - 1]), { kind: "setValue", path: [1], value: "it's" });
});

test("performAction on Linux: the python3 that has pyatspi, expect, and keystrokes through xdotool", async () => {
  const t = { pid: 7 };
  const calls = [];
  // Only /usr/bin/python3.12 has pyatspi; python3 on PATH doesn't.
  const run = async (f, a) => {
    calls.push([f, ...a]);
    if (a[2] === "import pyatspi; print('pyatspi ok')") return f === "/usr/bin/python3.12" ? "pyatspi ok\n" : null;
    if (f === "/usr/bin/python3.12") return "ok\n";
    if (f === "xdotool" && a[0] === "getactivewindow") return "42\n";
    if (f === "xdotool" && a[0] === "getwindowpid") return "7\n";
    if (f === "xdotool" && a[0] === "getwindowgeometry") return "WINDOW=42\nX=0\nY=0\nWIDTH=800\nHEIGHT=600\n";
    if (f === "xdotool") return "";
    return null;
  };
  assert.equal(await atspiPython(run), "/usr/bin/python3.12");
  const r = await performAction(t, { kind: "type", path: [0, 2], value: "hello", expect: { role: "entry", name: "Name" } }, { platform: "linux", run });
  assert.equal(r.ok, true);
  const script = calls.find(([f, , , s]) => f === "/usr/bin/python3.12" && s?.includes("grabFocus"));
  assert.deepEqual(JSON.parse(script.at(-1)), { kind: "type", path: [0, 2], value: "hello", expect: { role: "entry", name: "Name" } });
  assert.ok(calls.some(([f, a]) => f === "xdotool" && a === "windowactivate"), "the window comes to the front first");
  assert.deepEqual(calls.find(([f, a]) => f === "xdotool" && a === "type").slice(1), ["type", "--clearmodifiers", "--delay", "12", "--", "hello"]);
  // A key combination needs no element; it goes to what has focus.
  assert.equal((await performAction(t, { kind: "key", value: "ctrl+t" }, { platform: "linux", run })).ok, true);
  assert.deepEqual(calls.filter(([f, a]) => f === "xdotool" && a === "key").at(-1).slice(1), ["key", "--clearmodifiers", "--", "ctrl+t"]);
  assert.match((await performAction(t, { kind: "key", value: "ctrl+t; rm -rf" }, { platform: "linux", run })).reason, /key names/);
  assert.match((await performAction(t, { kind: "type", value: "" }, { platform: "linux", run })).reason, /needs a value/);
  // The script refusing (a password field, a moved control) is not success, and nothing is typed.
  const before = calls.filter(([f, a]) => f === "xdotool" && a === "type").length;
  const refused = await performAction(t, { kind: "type", path: [1], value: "x" }, { platform: "linux",
    run: async (f, a) => (f === "/usr/bin/python3.12" && a[2]?.includes("grabFocus") ? "refused: Morse doesn't type into password fields\n" : run(f, a)) });
  assert.equal(refused.ok, false);
  assert.match(refused.reason, /password/);
  assert.equal(calls.filter(([f, a]) => f === "xdotool" && a === "type").length, before);
  // Elsewhere, type and key say they aren't there yet.
  assert.equal((await performAction(t, { kind: "key", value: "ctrl+t" }, { platform: "darwin", run })).unavailable, true);
  // No pyatspi anywhere: unavailable, saying what to install.
  const none = await performAction(t, { kind: "press", path: [0] }, { platform: "linux", run: async () => null });
  assert.match(none.reason, /python3-pyatspi/);
});

test("x11Window: the focused window when it's the app's, else its largest visible one; cached while it lives", async () => {
  const geo = { 10: [0, 0, 300, 200], 11: [50, 60, 1200, 800], 99: [0, 0, 1600, 1000] };
  const calls = [];
  let active = "99", alive = new Set(["10", "11", "99"]);
  const run = async (f, a) => {
    calls.push(a.join(" "));
    if (a[0] === "getactivewindow") return `${active}\n`;
    if (a[0] === "getwindowpid") return a[1] === "99" ? "500\n" : "7\n";
    if (a[0] === "search") return a.at(-1) === "7" ? "10\n11\n" : a.at(-1) === "8" ? "" : null;
    if (a[0] === "getwindowgeometry") { const g = alive.has(a[2]) && geo[a[2]]; return g ? `WINDOW=${a[2]}\nX=${g[0]}\nY=${g[1]}\nWIDTH=${g[2]}\nHEIGHT=${g[3]}\n` : null; }
    return null;
  };
  const cache = {};
  const t = { pid: 7, pids: [7, 8] };
  assert.deepEqual(await x11Window(t, run, cache), { wid: "11", bounds: { x: 50, y: 60, width: 1200, height: 800 }, frontmost: false }, "another app is in front: the app's largest window");
  active = "10";
  assert.equal((await x11Window(t, run, cache)).wid, "11", "the window followed stays chosen while it lives");
  assert.equal((await x11Window(t, run, cache)).frontmost, false);
  alive.delete("11");
  assert.deepEqual(await x11Window(t, run, cache), { wid: "10", bounds: { x: 0, y: 0, width: 300, height: 200 }, frontmost: true }, "gone: the focused window of the app");
  const b = await windowBounds(t, { platform: "linux", run, cache: {} });
  assert.equal(b.ok, true);
  assert.equal(b.window, "10");
  assert.equal(b.frontmost, true);
});

test("linuxReadiness: plain words for what's missing, and it only reads", async () => {
  const rows = async (have, bus) => linuxReadiness({ env: { DISPLAY: ":0" }, run: async (f, a) => {
    if (f === "/bin/sh") { const bin = a[1].split(" ").pop(); return have.includes(bin) ? `/usr/bin/${bin}\n` : null; }
    if (a[2] === "import pyatspi; print('pyatspi ok')") return have.includes("pyatspi") ? "pyatspi ok" : null;
    if (f === "dbus-send") { if (a.includes("org.a11y.Bus.GetAddress")) return bus ? "string unix:path=/x" : null; return bus === "on" ? "variant boolean true" : "variant boolean false"; }
    return null;
  } });
  const none = await rows([], null);
  assert.match(none.find((r) => r.label === "xdotool").text, /apt install xdotool/);
  assert.match(none.find((r) => r.label === "app controls").text, /python3-pyatspi/);
  const off = await rows(["xdotool", "dbus-send", "import", "pyatspi"], "off");
  assert.match(off.find((r) => r.label === "accessibility").text, /accessibility is off/);
  assert.equal(off.find((r) => r.label === "accessibility").ok, null);
  const on = await rows(["xdotool", "dbus-send", "import", "pyatspi"], "on");
  assert.ok(on.every((r) => r.ok === true), JSON.stringify(on));
  const wayland = await linuxReadiness({ env: { WAYLAND_DISPLAY: "wayland-0" }, run: async () => null });
  assert.match(wayland[0].text, /Wayland/);
});

test("trees: password fields are marked and their value dropped; states kept; find ranks exact and visible first", () => {
  const t = parseAtspi({ role: "frame", name: "Sign in", states: ["showing"], children: [
    { role: "password text", name: "Password", value: "hunter2", states: ["showing", "focusable"], children: [] },
    { role: "push button", name: "New tab (hidden)", states: [], children: [] },
    { role: "push button", name: "New Tab", states: [], children: [] },
    { role: "push button", name: "Open New Tab here", states: ["showing"], children: [] },
    { role: "push button", name: "New Tab", states: ["showing"], children: [] },
  ] });
  assert.equal(t.children[0].secret, true);
  assert.equal(t.children[0].value, undefined, "a password's value is never kept");
  assert.ok(!JSON.stringify(t).includes("hunter2"));
  assert.deepEqual(findNodes(t, "new tab").map((n) => n.id), ["[4]", "[2]", "[3]", "[1]"]);
  assert.equal(parseMacAx({ role: "AXTextField", subrole: "AXSecureTextField", value: "pw", children: [] }).secret, true);
  assert.equal(parseMacAx({ role: "AXTextField", subrole: "AXSecureTextField", value: "pw", children: [] }).value, undefined);
  assert.equal(parseWinUia({ ControlType: "ControlType.Edit", IsPassword: true, Value: "pw" }).value, undefined);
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

test("overlay elements: onClick steps validated, keys given, found by key", () => {
  const ok = { kind: "ui", overlay: { elements: [
    { type: "button", id: "new-tab", label: "New tab", onClick: { kind: "press", selector: "New Tab", role: "push button" } },
    { type: "panel", elements: [{ type: "text", text: "x" }, { type: "button", label: "Go", onClick: [{ kind: "focus", selector: "Address" }, { kind: "type", value: "x" }, { kind: "key", value: "Return" }] }] },
  ] } };
  assert.deepEqual(validateOverlayPart(ok).errors, []);
  const bad = (el) => validateOverlayPart({ kind: "ui", overlay: { elements: [el] } }).errors.join("; ");
  assert.match(bad({ type: "button", onClick: { kind: "launch-missiles", selector: "x" } }), /onClick kind/);
  assert.match(bad({ type: "button", onClick: { kind: "press" } }), /selector, path or element/);
  assert.match(bad({ type: "button", id: "has space" }), /id must be/);
  assert.match(bad({ type: "group", elements: [{ type: "nope" }] }), /element 0\.0 type/);
  const n = normaliseOverlay(ok.overlay);
  assert.deepEqual([n.elements[0].key, n.elements[1].key, n.elements[1].elements[1].key], ["new-tab", "e1", "e1.1"]);
  assert.equal(elementByKey(n, "e1.1").label, "Go");
  assert.equal(elementByKey(n, "nope"), null);
});

test("overlay timers: stopwatch, countdown and clock are valid; bad ones say what is wrong", () => {
  const part = (el) => ({ kind: "ui", overlay: { anchor: "top-right", elements: [el] } });
  for (const el of [
    { type: "timer" },
    { type: "timer", id: "stopwatch", mode: "stopwatch", autostart: true, label: "Focus" },
    { type: "timer", mode: "countdown", seconds: 1500 },
    { type: "timer", mode: "countdown", seconds: 86400 },
    { type: "timer", mode: "clock" },
    { type: "group", elements: [{ type: "label", text: "Up" }, { type: "timer" }] },
  ]) assert.deepEqual(validateOverlayPart(part(el)).errors, [], JSON.stringify(el));
  const bad = (el) => validateOverlayPart(part(el)).errors.join("; ");
  assert.match(bad({ type: "timer", mode: "egg" }), /timer mode must be one of stopwatch, countdown, clock/);
  assert.match(bad({ type: "timer", mode: "countdown" }), /a countdown needs it/);
  for (const seconds of [0, -5, 1.5, 86401, "60"]) assert.match(bad({ type: "timer", mode: "countdown", seconds }), /whole number from 1 to 86400/, String(seconds));
  assert.match(bad({ type: "timer", seconds: 0 }), /whole number/, "seconds is checked on any timer that gives it");
  assert.match(bad({ type: "timer", autostart: "yes" }), /autostart must be true or false/);
  assert.match(bad({ type: "timer", onClick: { kind: "press", selector: "x" } }), /takes no onClick/);
  assert.match(bad({ type: "timer", elements: [] }), /holds no elements/);
  // The exact part the agent first tried for Ghostty now has a clear way in: type "timer".
  assert.match(bad({ type: "clock-face" }), /button, panel, text, label, toggle, group, timer/);
});

test("a dragged part: its offset is checked, moves it from its anchor's spot, and never leaves the window", () => {
  const part = (offset) => ({ kind: "ui", overlay: { anchor: "top-right", offset, elements: [{ type: "timer" }] } });
  assert.deepEqual(validateOverlayPart(part({ x: -300, y: 40 })).errors, []);
  for (const bad of [{ x: 1 }, { x: "1", y: 2 }, { x: NaN, y: 0 }, { x: 0, y: Infinity }, { x: 20001, y: 0 }, 5, null])
    assert.equal(validateOverlayPart(part(bad)).ok, bad === null, JSON.stringify(bad));
  assert.deepEqual(cleanOffset({ x: 10.6, y: -3.2 }), { x: 11, y: -3 });
  assert.equal(cleanOffset({ x: 1 }), null);

  const bounds = { x: 100, y: 100, width: 800, height: 600 };
  const home = computeRegion(bounds, { anchor: "top-right" });
  assert.deepEqual(home, { x: 528, y: 112, width: 360, height: 48 });
  assert.deepEqual(computeRegion(bounds, { anchor: "top-right", offset: { x: -200, y: 300 } }), { x: 328, y: 412, width: 360, height: 48 });
  // Dragged past an edge, it stops at the window's edge; a window that shrank pulls it back in.
  assert.deepEqual(computeRegion(bounds, { anchor: "top-right", offset: { x: 5000, y: -5000 } }), { x: 540, y: 100, width: 360, height: 48 });
  assert.deepEqual(computeRegion(bounds, { anchor: "top-right", offset: { x: -5000, y: 5000 } }), { x: 100, y: 652, width: 360, height: 48 });
  assert.deepEqual(computeRegion(bounds, { anchor: "top-right", offset: { x: "no", y: 1 } }), home, "a bad offset is ignored");
});

test("amendOverlayPart: the moved spot and a countdown's new length go into the part as the agent wrote it", () => {
  const overlay = { anchor: "top-right", elements: [{ type: "label", text: "Tea" }, { type: "group", elements: [{ type: "timer", mode: "countdown", seconds: 300 }] }, { type: "timer", id: "focus", mode: "countdown", seconds: 1500 }, { type: "timer", id: "sw" }] };
  const before = JSON.stringify(overlay);
  const moved = amendOverlayPart(overlay, { offset: { x: -40, y: 12.4 } });
  assert.deepEqual(moved.offset, { x: -40, y: 12 });
  assert.equal(moved.elements, overlay.elements, "elements untouched when only moved");
  const set = amendOverlayPart(overlay, { timer: { key: "e1.0", seconds: 420 } });
  assert.equal(set.elements[1].elements[0].seconds, 420, "found by its place");
  assert.equal(amendOverlayPart(overlay, { timer: { key: "focus", seconds: 60 } }).elements[2].seconds, 60, "found by its id");
  assert.equal(amendOverlayPart(overlay, { timer: { key: "sw", seconds: 60 } }).elements[3].seconds, undefined, "only a countdown has a length");
  assert.equal(amendOverlayPart(overlay, { timer: { key: "focus", seconds: 0 } }).elements[2].seconds, 1500, "a bad length changes nothing");
  assert.equal(amendOverlayPart(overlay, { offset: { x: "x" } }).offset, undefined);
  assert.equal(JSON.stringify(overlay), before, "the part given is left as it was");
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

// How a native part shows live values (morse.overlay.set, routed by src/mods/apply.js).
test("ui adapter: setText changes an overlay element by id and re-sends the overlay", () => withChild(async target => {
  const session = await ui.attach(target, {
    platform: "darwin", helper: "/h",
    run: async (f, a) => (a[0] === "bounds" ? JSON.stringify({ x: 0, y: 0, w: 400, h: 300 }) : MAC_AX),
    subscribe: () => () => {},
  });
  const events = [];
  session.on("overlay", e => events.push(e));
  const a = await session.apply({ kind: "ui", overlay: { elements: [{ type: "panel", id: "log", label: "Log", elements: [{ type: "text", id: "total", text: "Total: 0" }, { type: "button", id: "go", label: "Go" }] }] } });
  const b = await session.apply({ kind: "ui", overlay: { elements: [{ type: "text", id: "total", text: "other" }] } });
  assert.equal(session.setText("total", "Total: 42", { ids: [a.handle.id] }), 1, "only the overlays asked for");
  const last = events.at(-1);
  assert.equal(last.id, a.handle.id);
  assert.equal(last.overlay.elements[0].elements[0].text, "Total: 42");
  assert.equal(session.setText("go", "Again"), 1);
  assert.equal(events.at(-1).overlay.elements[0].elements[1].label, "Again", "a button shows it as its label");
  const t = await session.apply({ kind: "ui", overlay: { elements: [{ type: "timer", id: "focus", label: "Focus" }] } });
  assert.equal(session.setText("focus", "Break", { ids: [t.handle.id] }), 1);
  assert.equal(events.at(-1).overlay.elements[0].label, "Break", "a timer shows it as its label");
  assert.equal(session.setText("log", "Calculations"), 1);
  assert.equal(events.at(-1).overlay.elements[0].title, "Calculations", "a panel as its title");
  assert.equal(session.setText("nope", "x"), 0);
  assert.equal(session.setText("total", "both"), 2, "without ids, every overlay of the session");
  void b;
  await session.detach();
  assert.equal(session.setText("total", "after"), 0, "nothing once detached");
}));

test("ui adapter: adjust moves a part, sets a countdown's length, and re-sends it at its new place", () => withChild(async target => {
  const session = await ui.attach(target, {
    platform: "darwin", helper: "/h",
    run: async (f, a) => (a[0] === "bounds" ? JSON.stringify({ x: 0, y: 0, w: 800, h: 600 }) : MAC_AX),
    subscribe: () => () => {},
  });
  const events = [];
  session.on("overlay", e => events.push(e));
  const { handle } = await session.apply({ kind: "ui", overlay: { anchor: "top-right", elements: [{ type: "timer", id: "tea", mode: "countdown", seconds: 300 }, { type: "timer", id: "sw" }] } });
  const home = events.at(-1).region;
  assert.deepEqual(session.adjust(handle.id, { offset: { x: -100, y: 50 } }), { offset: { x: -100, y: 50 } });
  assert.deepEqual(events.at(-1).region, { ...home, x: home.x - 100, y: home.y + 50 });
  assert.deepEqual(events.at(-1).overlay.offset, { x: -100, y: 50 });
  assert.deepEqual(session.adjust(handle.id, { timer: { key: "tea", seconds: 420 } }), { timer: { key: "tea", seconds: 420 } });
  assert.equal(events.at(-1).overlay.elements[0].seconds, 420);
  assert.deepEqual(events.at(-1).region, { ...home, x: home.x - 100, y: home.y + 50 }, "a new length keeps the spot");
  assert.throws(() => session.adjust(handle.id, { timer: { key: "sw", seconds: 60 } }), /no countdown/);
  assert.throws(() => session.adjust(handle.id, { offset: { x: "a", y: 1 } }), /nothing to change/);
  assert.throws(() => session.adjust("nope", { offset: { x: 1, y: 1 } }), (e) => e.code === "gone");
  await session.detach();
  assert.throws(() => session.adjust(handle.id, { offset: { x: 1, y: 1 } }), /detached/);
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

test("ui adapter: keys and blind clicks go with Morse's bar out of the way; a press through the accessibility layer needs no such thing", () => withChild(async target => {
  const order = [];
  const run = async (f, a) => { if (a[0] === "act") { order.push(JSON.parse(a[2]).kind); return "ok"; } if (f === "osascript") { order.push("mouse"); return "ok"; } if (a[0] === "bounds") return JSON.stringify({ x: 0, y: 0, w: 4000, h: 3000 }); return MAC_AX; };
  const aside = async (what, fn) => { order.push(`aside ${what}`); try { return await fn(); } finally { order.push("over"); } };
  const session = await ui.attach(target, { platform: "darwin", helper: "/h", run, aside });
  await session.apply({ kind: "ui", automation: { kind: "key", value: "Return" } });
  await session.apply({ kind: "ui", automation: { kind: "type", value: "hi" } });
  await session.apply({ kind: "ui", automation: { kind: "press", path: [0] } });
  await session.apply({ kind: "ui", automation: { kind: "press", position: { x: 3900, y: 2900 } } });
  assert.deepEqual(order, ["aside keys", "key", "over", "aside keys", "type", "over", "press", "aside click", "mouse", "over"]);
  const stuck = await ui.attach(target, { platform: "darwin", helper: "/h", run, aside: async () => { throw new Error("Morse's bar didn't get out of the way"); } });
  order.length = 0;
  await assert.rejects(stuck.apply({ kind: "ui", automation: { kind: "key", value: "Return" } }), /out of the way/);
  assert.deepEqual(order, [], "nothing was sent");
  await session.detach(); await stuck.detach();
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
  assert.deepEqual(acts[1], { kind: "setValue", path: [1], value: "new", expect: { role: "textfield", name: "Search" } }, "what it found goes along, so a moved control isn't mistaken");
  assert.equal(await session.revert(set.handle), true);
  assert.deepEqual(acts[2], { kind: "setValue", path: [1], value: "old text" }, "revert restores the previous value");

  await assert.rejects(session.apply({ kind: "ui", automation: { kind: "press", selector: "Nope" } }), /no element matching/);
  await assert.rejects(session.apply({ kind: "ui", automation: { kind: "press", selector: "Search", role: "button" } }), /no element matching "Search" \(button\)/, "role narrows the selector");
  const failing = await ui.attach(target, { platform: "darwin", helper: "/h", run: async (f, a) => (a[0] === "act" ? null : MAC_AX) });
  await assert.rejects(failing.apply({ kind: "ui", automation: { kind: "press", path: [0] } }), e => e.code === "unavailable");
  await failing.detach();
  await session.detach();
}));

test("ui adapter: a click on an overlay element runs its onClick on the app and is reported", () => withChild(async target => {
  const acts = [];
  const run = async (f, a) => { if (a[0] === "act") { const x = JSON.parse(a[2]); acts.push(x); return x.path[0] === 1 ? "no" : "ok"; } return a[0] === "bounds" ? JSON.stringify({ x: 0, y: 0, w: 400, h: 300 }) : MAC_AX; };
  const session = await ui.attach(target, { platform: "darwin", helper: "/h", run, subscribe: () => () => {} });
  const clicks = [], overlays = [];
  session.on("click", e => clicks.push(e));
  session.on("overlay", e => overlays.push(e));
  const { handle } = await session.apply({ kind: "ui", overlay: { elements: [
    { type: "button", id: "go", label: "New", onClick: { kind: "press", selector: "New Note" } },
    { type: "button", label: "Broken", onClick: [{ kind: "press", selector: "New Note" }, { kind: "setValue", selector: "Search", value: "x" }] },
    { type: "text", text: "just words" },
  ] } });
  assert.equal(overlays[0].overlay.elements[1].key, "e1", "the shell gets each element's key");
  assert.deepEqual(await session.click(handle.id, "go"), { ok: true, ran: 1 });
  assert.equal(acts.at(-1).kind, "press");
  assert.deepEqual(clicks.at(-1), { id: handle.id, key: "go", ok: true, ran: 1 });
  const broken = await session.click(handle.id, "e1");
  assert.equal(broken.ok, false);
  assert.equal(broken.ran, 1, "stops at the step that failed");
  assert.equal(clicks.at(-1).ok, false);
  assert.deepEqual(await session.click(handle.id, "e2"), { ok: true, ran: 0 }, "an element with no onClick only reports the click");
  await assert.rejects(session.click(handle.id, "zzz"), /no element/);
  await session.revert(handle);
  await assert.rejects(session.click(handle.id, "go"), e => e.code === "gone");
  await session.detach();
}));

test("ui adapter: screenshot rejects with code 'unavailable' when it can't be taken", () => withChild(async target => {
  const session = await ui.attach(target, { platform: "linux", run: async () => null });
  await assert.rejects(session.inspect({ what: "screenshot" }), e => e.code === "unavailable" && /X11/.test(e.message));
  await session.detach();
}));

test("ui adapter: probe stays available without pre-refusing on ownership", async () => {
  await withChild(async target => assert.equal((await ui.probe(target)).ok, true));
  const exited = spawn(process.execPath, ["-e", "0"], { stdio: "ignore" });
  await new Promise(r => exited.once("exit", r));
  assert.equal((await ui.probe({ pid: exited.pid, owner: { isCurrentUser: false } })).ok, true);
});

test("ui adapter on macOS: no Accessibility permission is asked about first; a yes or an unknown answer isn't", async () => {
  const { macAccessibility } = await import("../../src/adapters/ui/ax.js");
  const calls = [];
  const answer = (out) => async (file, args) => { calls.push([file, args]); return out; };
  // The OS is asked, through JXA, about the app this process runs for: no prompt.
  assert.equal(await macAccessibility({ run: answer("no\n") }), false);
  assert.equal(calls[0][0], "osascript");
  assert.deepEqual(calls[0][1].slice(0, 3), ["-l", "JavaScript", "-e"]);
  assert.match(calls[0][1][3], /AXIsProcessTrusted\(\)/);
  assert.doesNotMatch(calls[0][1][3], /Prompt|WithOptions/, "checking never shows anything");
  assert.equal(await macAccessibility({ run: answer("yes\n") }), true);
  assert.equal(await macAccessibility({ run: answer(null) }), null, "osascript failed: not known");
  assert.equal(await macAccessibility({ run: answer("maybe") }), null);

  const target = { pid: 4242, name: "Ghostty", platform: "darwin" };
  const off = await ui.probe(target, { run: answer("no") });
  assert.equal(off.ok, true, "the adapter still attaches: what needs the permission says why when it fails");
  assert.equal(off.needsPermission, "accessibility");
  assert.equal((await ui.probe(target, { run: answer("yes") })).needsPermission, undefined);
  assert.equal((await ui.probe(target, { run: answer(null) })).needsPermission, undefined, "never asks the person on a guess");
  // Elsewhere there is no such permission, and nothing is run.
  const before = calls.length;
  for (const platform of ["linux", "win32"]) assert.equal((await ui.probe({ ...target, platform }, { run: answer("no") })).needsPermission, undefined);
  assert.equal(calls.length, before);
});

test("ui adapter on macOS: a failed read says what's missing, and that Morse asks for it itself", async () => {
  const r = await readTree({ pid: 1, platform: "darwin" }, { run: async () => null });
  assert.equal(r.ok, false);
  assert.match(r.reason, /no window open, or Morse doesn't have macOS's Accessibility permission/);
  assert.match(r.reason, /Morse asks the person for that itself; don't ask them to change settings/);
});

test("Windows scripts compile the UIA/MSAA helper once and call it; values are quoted for PowerShell", async () => {
  const { winUiaTreeScript, winActScript } = await import("../../src/adapters/ui/ax.js");
  const { WIN_UIA_CS } = await import("../../src/adapters/ui/win-uia.js");
  const tree = winUiaTreeScript(7);
  assert.match(tree, /-OutputAssembly/);
  assert.match(tree, /\[MorseWin\]::Tree\(7, \d+, \d+\)/);
  const act = winActScript(7, { kind: "setValue", path: [0, 2], value: "it's" });
  assert.match(act, /\[MorseWin\]::Act\(7, \[int\[\]\]@\(0,2\), 'setValue', 'it''s', \[NullString\]::Value, \[NullString\]::Value, \d+\)/);
  const typed = winActScript(7, { kind: "type", path: null, value: "x", keys: "x" });
  assert.match(typed, /FocusSecret/, "type checks the focused control isn't a password field");
  assert.ok(typed.indexOf("Front") < typed.indexOf("SendWait"), "and that the window is in front, before any key is sent");
  // The MSAA side: the menu bar, password state, and the Win32 password style.
  for (const bit of ["OBJID_MENU", "0x20000000", "ES_PASSWORD", "accDoDefaultAction"]) assert.ok(WIN_UIA_CS.includes(bit), bit);
});
