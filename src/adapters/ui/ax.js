// The OS accessibility layer, per platform: read the target window's tree and
// bounds, perform an accessibility action, capture the window.
//
// Each platform has its own API and no portable binding, so each shells out to
// what ships with the OS, and a pure parser normalises the result:
//
//   macOS    System Events via JXA (osascript -l JavaScript), or a native
//            helper when one is configured (opts.helper: `<helper> tree|bounds|act <pid> [json]`).
//            Needs the Accessibility permission (and Screen Recording for a
//            capture); without it the call fails and says so.
//   Windows  UI Automation from PowerShell.
//   Linux    AT-SPI2 through pyatspi, where a desktop session provides it
//            (the python3 that has pyatspi is found once: often /usr/bin's,
//            not the one first on PATH); window choice, bounds, focus,
//            keystrokes and capture through X11 (xdotool, ImageMagick).
//
// Password fields are never read or typed into, on any OS: the tree marks
// them `secret` with no value, and setValue / type / key refuse them.
//
// Morse's own windows are never read, pressed or captured (ownWindows): they
// ask for the person's OK and show their account, and a change that could
// press "Allow" itself would take that say away. Overlays may still be drawn
// over them (windowBounds stays open).
//
// Everything is async and takes an injectable `run(file, args)` -> stdout|null,
// so the parsers and the flow are tested against recorded output on any
// machine. Only the Linux tools can be exercised on Linux CI; the macOS and
// Windows scripts are not run in this repository's tests.
//
// Normalised node: { id, role, name, value?, bounds?, actions, states?, secret?, path:[int], children }
// where id is JSON.stringify(path) — what ui_act takes back as `element`.

import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { psArgs } from "../../shared/powershell.js";
import { WIN_UIA_CS } from "./win-uia.js";
import { createHash } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { hostPid, isMorseProcess, isSelfTarget } from "../../targets/self.js";
import { fitImage } from "../../shared/image.js";

const MAX_DEPTH = 6, MAX_KIDS = 40;            // macOS / Windows scripts (each step is slow there)
const LINUX_LIMITS = { depth: 40, kids: 200, nodes: 5000 };   // AT-SPI is fast; browsers nest deep

export const defaultRun = (file, args, { timeout = 15000, env } = {}) => new Promise(resolve => {
  execFile(file, args, { encoding: "utf8", timeout, windowsHide: true, maxBuffer: 32 << 20, ...(env && { env }) }, (err, out) => resolve(err ? null : out));
});

const unavailable = reason => ({ ok: false, unavailable: true, reason });

/** Is `target` Morse itself (or one of its processes)? Then nothing here reads, presses or captures it. */
export function ownWindows(target) {
  if (!target || typeof target !== "object") return false;
  if (isSelfTarget(target)) return true;
  const pids = [target.pid, ...(Array.isArray(target.pids) ? target.pids : [])].filter((p) => p != null);
  return pids.some((pid) => isMorseProcess({ pid })) || isMorseProcess({ exe: target.exe });
}
export const OWN_WINDOWS = "Morse doesn't read or press its own windows: they ask for your OK. Change Morse with self parts";

// macOS: does the OS let Morse use other apps' controls (the Accessibility
// permission)? Asked of the OS for the app this process runs for (Morse.app;
// app/host/src/launch.rs), with no prompt. true / false, or null when it
// couldn't tell. A yes is kept for a minute: every attach asks.
const JXA_TRUSTED = `ObjC.import("ApplicationServices"); $.AXIsProcessTrusted() ? "yes" : "no"`;
const TRUSTED_FOR_MS = 60_000;
let trustedAt = 0;
export async function macAccessibility({ run = defaultRun, now = Date.now } = {}) {
  if (run === defaultRun && now() - trustedAt < TRUSTED_FOR_MS) return true;
  const out = String((await run("osascript", ["-l", "JavaScript", "-e", JXA_TRUSTED], { timeout: 5000 })) ?? "").trim();
  if (out === "yes" && run === defaultRun) trustedAt = now();
  return out === "yes" ? true : out === "no" ? false : null;
}


// ---- normalisers (pure) ----------------------------------------------------

function normalise(v, pick) {
  if (!v || typeof v !== "object") return null;
  const walk = (n, p) => {
    const kids = (pick.children(n) || []).slice(0, LINUX_LIMITS.kids);
    const secret = !!pick.secret?.(n);
    const states = pick.states?.(n);
    const ident = pick.identifier?.(n);
    return {
      id: JSON.stringify(p),
      role: pick.role(n),
      name: String(pick.name(n) ?? ""),
      ...(ident ? { identifier: String(ident) } : {}),
      ...(!secret && pick.value(n) != null ? { value: String(pick.value(n)) } : {}),
      bounds: pick.bounds(n),
      actions: (pick.actions(n) || []).map(String),
      ...(Array.isArray(states) ? { states: states.map(String) } : {}),
      ...(secret ? { secret: true } : {}),
      path: p,
      children: kids.map((c, i) => walk(c, [...p, i])),
    };
  };
  return walk(v, []);
}
const json = s => { if (typeof s !== "string") return s; try { return JSON.parse(s); } catch { return null; } };
const stripAx = s => String(s || "").replace(/^AX/, "").toLowerCase();
const rect4 = a => (Array.isArray(a) && a.length === 4 && a.every(Number.isFinite) ? { x: a[0], y: a[1], width: a[2], height: a[3] } : null);
export function frameOf(f) {
  if (!f) return null;
  if (Array.isArray(f)) return rect4(f);
  const r = { x: f.x, y: f.y, width: f.w ?? f.width, height: f.h ?? f.height };
  return Object.values(r).every(Number.isFinite) ? r : null;
}

// macOS: { role:"AXButton", title|AXTitle|name|AXDescription, identifier|AXIdentifier, value|AXValue, frame|AXFrame, actions|AXActions, children|AXChildren }
export function parseMacAx(input) {
  return normalise(json(input), {
    role: n => stripAx(n.role || n.AXRole || "unknown"),
    name: n => n.title ?? n.AXTitle ?? n.name ?? n.AXDescription ?? "",
    identifier: n => n.identifier || n.AXIdentifier || null,
    value: n => n.value ?? n.AXValue,
    bounds: n => frameOf(n.frame || n.AXFrame),
    actions: n => (n.actions || n.AXActions || []).map(stripAx),
    secret: n => /SecureTextField/.test(String(n.subrole || n.AXSubrole || "")),
    children: n => n.children || n.AXChildren,
  });
}

// Windows UIA: { ControlType:"ControlType.Button", Name, AutomationId, Value, BoundingRectangle:[x,y,w,h], Patterns, Children }
export function parseWinUia(input) {
  return normalise(json(input), {
    role: n => String(n.ControlType || "unknown").replace(/^ControlType\./, "").replace(/ControlType$/, ""),
    name: n => n.Name ?? "",
    identifier: n => n.AutomationId || n.identifier || null,
    value: n => n.Value,
    bounds: n => rect4(n.BoundingRectangle),
    actions: n => n.Patterns,
    states: n => n.States,
    secret: n => n.IsPassword === true,
    children: n => n.Children,
  });
}

// AT-SPI2 (our pyatspi dump): { role, name, identifier?, value, extents:[x,y,w,h], actions, states, secret, children }
export function parseAtspi(input) {
  return normalise(json(input), {
    role: n => n.role || "unknown",
    name: n => n.name ?? "",
    identifier: n => n.identifier || n["accessible-id"] || null,
    value: n => n.value,
    bounds: n => rect4(n.extents),
    actions: n => n.actions,
    states: n => n.states,
    secret: n => n.secret === true || n.role === "password text",
    children: n => n.children,
  });
}

export function parseWinRect(out) {
  const m = /Left=(-?\d+).*Top=(-?\d+).*Right=(-?\d+).*Bottom=(-?\d+)/s.exec(out || "");
  if (!m) return null;
  const [l, t, r, b] = m.slice(1).map(Number);
  return r > l && b > t ? { x: l, y: t, width: r - l, height: b - t } : null;
}
export function parseXdotoolShell(out) {
  const g = {};
  for (const line of String(out || "").split("\n")) { const m = /^(\w+)=(-?\d+)$/.exec(line.trim()); if (m) g[m[1]] = Number(m[2]); }
  return g.X == null || g.WIDTH == null ? null : { x: g.X, y: g.Y, width: g.WIDTH, height: g.HEIGHT };
}

// ---- tree ------------------------------------------------------------------

// { ok, tree, source } | { ok:false, unavailable, reason }
export async function readTree(target, { platform = target?.platform || process.platform, run = defaultRun, helper = null } = {}) {
  if (ownWindows(target)) return unavailable(OWN_WINDOWS);
  const pid = String(target.pid);
  if (platform === "darwin") {
    const out = helper ? await run(helper, ["tree", pid]) : await run("osascript", ["-l", "JavaScript", "-e", JXA_TREE, pid]);
    const tree = out ? parseMacAx(out) : null;
    return tree ? { ok: true, tree, source: helper ? "mac-ax-helper" : "mac-system-events" }
      : unavailable("couldn't read this app's accessibility tree: it has no window open, or Morse doesn't have macOS's Accessibility permission (Morse asks the person for that itself; don't ask them to change settings)");
  }
  if (platform === "win32") {
    const out = await run("powershell", psArgs(winUiaTreeScript(target.pid)), { timeout: 30000 });
    const tree = out ? parseWinUia(out.replace(/^﻿/, "")) : null;
    return tree ? { ok: true, tree, source: "win-uia" } : unavailable("UI Automation couldn't read this app's main window");
  }
  const py = await atspiPython(run);
  if (!py) return unavailable("Morse can't read app controls here: no python3 with pyatspi (on Debian or Ubuntu: apt install python3-pyatspi at-spi2-core)");
  const out = await run(py, ["-I", "-c", ATSPI_TREE_PY, pid, JSON.stringify(LINUX_LIMITS)]);
  const tree = out && out.trim() ? parseAtspi(out) : null;
  return tree ? { ok: true, tree, source: "at-spi2" }
    : unavailable("this app isn't on the accessibility bus: it has no window yet, or accessibility is off in this desktop session (a screen reader turns it on; for Chromium-based apps start them with --force-renderer-accessibility)");
}

// The python3 that can import pyatspi. Distributions install pyatspi for their
// own python3 (/usr/bin), which is often not the first python3 on PATH. Found
// once per `run` and remembered; a miss is asked again next time (it may have
// been installed since).
const PY_CANDIDATES = () => [process.env.MORSE_PYTHON, "python3", "/usr/bin/python3",
  ...Array.from({ length: 10 }, (_, i) => `/usr/bin/python3.${16 - i}`)].filter(Boolean);
const pyFound = new WeakMap();
export async function atspiPython(run = defaultRun) {
  if (pyFound.has(run)) return pyFound.get(run);
  for (const py of [...new Set(PY_CANDIDATES())]) {
    const out = await run(py, ["-I", "-c", "import pyatspi; print('pyatspi ok')"], { timeout: 8000 });
    if (out && out.includes("pyatspi ok")) { pyFound.set(run, py); return py; }
  }
  return null;
}

// A node by path, or null.
export function nodeAt(tree, p) {
  let n = tree;
  for (const i of p || []) { n = n?.children?.[i]; if (!n) return null; }
  return n;
}

// Find an unnamed (or named) control by its accessibility identifier
// (AXIdentifier on macOS nibs, AutomationId on Windows UIA, accessible-id on AT-SPI).
export function findByIdentifier(tree, identifier) {
  if (!tree || !identifier) return null;
  const want = String(identifier);
  let found = null;
  const walk = (n) => {
    if (found) return;
    if (n.identifier === want) { found = n; return; }
    for (const c of n.children || []) walk(c);
  };
  walk(tree);
  return found;
}

// Find the deepest control in the tree whose bounding rectangle contains (x, y).
// Skips the root window container itself by default so clicks on an unnamed
// canvas region fall through to coordinate clicking.
export function nodeAtPosition(tree, pos, { includeRoot = false } = {}) {
  if (!tree || !pos || !Number.isFinite(pos.x) || !Number.isFinite(pos.y)) return null;
  const contains = (b) => b && pos.x >= b.x && pos.x <= b.x + b.width && pos.y >= b.y && pos.y <= b.y + b.height;
  let best = null;
  let bestDepth = -1;
  const walk = (n, depth) => {
    if ((includeRoot || depth > 0) && contains(n.bounds) && depth >= bestDepth) {
      best = n;
      bestDepth = depth;
    }
    for (const c of n.children || []) walk(c, depth + 1);
  };
  walk(tree, 0);
  return best;
}

// opts.aside(what, fn), for clicks at a point and for keys: runs fn with Morse's
// bar out of their way (src/service/aside.js). It is here, not in the callers, so
// none can forget it. Without a service there is no bar.
const noBar = (_what, fn) => fn();

// Click directly at a window-relative (default) or screen-absolute position { x, y }.
// Used for unnamed controls or canvas/nib items that do not expose AXPress.
export async function clickAtPosition(target, pos, { platform = target?.platform || process.platform, run = defaultRun, helper = null, cache = null, aside = noBar } = {}) {
  if (ownWindows(target)) return unavailable(OWN_WINDOWS);
  if (!pos || !Number.isFinite(pos.x) || !Number.isFinite(pos.y)) {
    return { ok: false, reason: "clickAtPosition needs finite numeric { x, y }" };
  }
  let x = Math.round(pos.x);
  let y = Math.round(pos.y);
  if (pos.relative !== false) {
    const b = await windowBounds(target, { platform, run, helper, cache });
    if (!b.ok) return b;
    x = Math.round(b.bounds.x + pos.x);
    y = Math.round(b.bounds.y + pos.y);
  }
  return aside("click", () => clickAt(x, y, { platform, run }));
}

async function clickAt(x, y, { platform, run }) {
  if (platform === "darwin") {
    const jxa = `ObjC.import("CoreGraphics");
var p = { x: ${x}, y: ${y} };
var down = $.CGEventCreateMouseEvent(null, $.kCGEventLeftMouseDown, p, $.kCGMouseButtonLeft);
var up = $.CGEventCreateMouseEvent(null, $.kCGEventLeftMouseUp, p, $.kCGMouseButtonLeft);
$.CGEventPost($.kCGHIDEventTap, down);
$.CGEventPost($.kCGHIDEventTap, up);
"ok";`;
    const out = await run("osascript", ["-l", "JavaScript", "-e", jxa]);
    return out && String(out).trim().endsWith("ok") ? { ok: true, position: { x, y } } : unavailable("CoreGraphics mouse click failed (Morse doesn't have macOS's Accessibility permission; Morse asks the person for it itself)");
  }
  if (platform === "win32") {
    const ps = `Add-Type -MemberDefinition '[DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y); [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, uint dx, uint dy, uint dwData, int dwExtraInfo);' -Name Mouse -Namespace Morse
[void][Morse.Mouse]::SetCursorPos(${x}, ${y}); [Morse.Mouse]::mouse_event(2,0,0,0,0); [Morse.Mouse]::mouse_event(4,0,0,0,0); 'ok'`;
    const out = await run("powershell", psArgs(ps));
    return out && String(out).trim().endsWith("ok") ? { ok: true, position: { x, y } } : unavailable("Win32 click failed");
  }
  const out = await run("xdotool", ["mousemove", "--sync", String(x), String(y), "click", "1"]);
  if (out != null) return { ok: true, position: { x, y } };
  if (isWayland()) {
    const ydo = await run("ydotool", ["mousemove", "--absolute", "-x", String(x), "-y", String(y)]);
    if (ydo != null) {
      const clk = await run("ydotool", ["click", "0xC0"]);
      if (clk != null) return { ok: true, position: { x, y }, transport: "wayland" };
    }
  }
  return unavailable("mouse click failed (needs xdotool on X11 or ydotool on Wayland)");
}

// Nodes whose name/value/role/identifier contains `text` (case-insensitive substring), or
// matches it as a regular expression (case-insensitive, per field, so "^7$"
// finds the button named 7 and "save|export" either): agents write both.
// An exact name match comes first, then what is on screen, then the rest, in
// tree order: "New Tab" finds the button called that before a tab whose title
// mentions it, and a visible control before a hidden one of the same name.
export function findNodes(tree, text, { role = null, limit = 50 } = {}) {
  const needle = String(text ?? "").toLowerCase();
  let rx = null;
  if (needle && /[\^$|()[\]*+?\\{}.]/.test(needle)) { try { rx = new RegExp(String(text), "i"); } catch { rx = null; } }
  const hits = [];
  const walk = n => {
    const hay = `${n.name}\n${n.identifier ?? ""}\n${n.value ?? ""}\n${n.role}`.toLowerCase();
    const hit = !needle || hay.includes(needle) || (rx && [n.name, n.identifier, n.value, n.role].some(f => f != null && rx.test(String(f))));
    if (hit && (!role || n.role.toLowerCase() === String(role).toLowerCase())) {
      hits.push({ id: n.id, role: n.role, name: n.name, ...(n.identifier ? { identifier: n.identifier } : {}), value: n.value, path: n.path, bounds: n.bounds, actions: n.actions,
        ...(n.states ? { states: n.states } : {}), ...(n.secret ? { secret: true } : {}) });
    }
    n.children.forEach(walk);
  };
  if (tree) walk(tree);
  const exact = h => needle && (h.name.toLowerCase() === needle || (rx && rx.source.startsWith("^") && rx.source.endsWith("$") && rx.test(h.name)));
  const rank = h => (exact(h) ? 0 : 2) + (!h.states || h.states.includes("showing") ? 0 : 1);
  return hits.map((h, i) => [rank(h), i, h]).sort((a, b) => a[0] - b[0] || a[1] - b[1]).slice(0, limit).map(x => x[2]);
}

// ---- window bounds -----------------------------------------------------------

// { ok, bounds } | { ok:false, unavailable, reason }
export async function windowBounds(target, { platform = target?.platform || process.platform, run = defaultRun, helper = null, cache = null } = {}) {
  const pid = String(target.pid);
  if (platform === "darwin") {
    const out = helper ? await run(helper, ["bounds", pid]) : await run("osascript", ["-l", "JavaScript", "-e", JXA_BOUNDS, pid]);
    const r = json(out);
    // The window on screen wins; a helper answers with one frame.
    const b = r && ("ax" in r || "screen" in r) ? frameOf(r.screen) || frameOf(r.ax) : frameOf(r);
    return b ? { ok: true, bounds: b } : unavailable("couldn't read the window's position (Accessibility permission, or no window)");
  }
  if (platform === "win32") {
    const b = parseWinRect(await run("powershell", psArgs(winBoundsScript(target.pid))));
    return b ? { ok: true, bounds: b } : unavailable("couldn't read the window's rectangle (no main window?)");
  }
  const w = await x11Window(target, run, cache);
  if (w) return { ok: true, bounds: w.bounds, window: w.wid, frontmost: w.frontmost };
  if (isWayland()) {
    const wl = await waylandWindow(target, run);
    if (wl) return { ok: true, bounds: wl.bounds, window: wl.wid, frontmost: wl.frontmost, transport: "wayland", compositor: wl.compositor };
  }
  return unavailable("no visible window found for this app (on X11 needs xdotool; on Wayland needs hyprctl or swaymsg)");
}

export function isWayland(env = process.env) {
  return Boolean(env && (env.WAYLAND_DISPLAY || env.XDG_SESSION_TYPE === "wayland"));
}

// Parse Hyprland (`hyprctl clients -j`) or Sway (`swaymsg -t get_tree`) window list for `target`.
export function parseHyprClients(text, pids) {
  const list = json(text);
  if (!Array.isArray(list)) return null;
  const set = new Set(pids);
  let best = null;
  for (const c of list) {
    if (!set.has(Number(c?.pid))) continue;
    const at = Array.isArray(c.at) ? c.at : [0, 0];
    const sz = Array.isArray(c.size) ? c.size : [0, 0];
    const bounds = { x: Number(at[0]) || 0, y: Number(at[1]) || 0, width: Number(sz[0]) || 0, height: Number(sz[1]) || 0 };
    if (bounds.width <= 1 || bounds.height <= 1) continue;
    const item = { wid: String(c.address || c.pid), bounds, frontmost: Boolean(c.focusHistoryID === 0 || c.focused), compositor: "hyprland" };
    if (!best || item.frontmost || bounds.width * bounds.height > best.bounds.width * best.bounds.height) best = item;
  }
  return best;
}

export function parseSwayTree(text, pids) {
  const root = json(text);
  if (!root || typeof root !== "object") return null;
  const set = new Set(pids);
  let best = null;
  const walk = (n) => {
    if (!n || typeof n !== "object") return;
    if (set.has(Number(n.pid)) && n.rect && n.rect.width > 1 && n.rect.height > 1) {
      const bounds = { x: Number(n.rect.x) || 0, y: Number(n.rect.y) || 0, width: Number(n.rect.width) || 0, height: Number(n.rect.height) || 0 };
      const item = { wid: String(n.id), bounds, frontmost: Boolean(n.focused), compositor: "sway" };
      if (!best || item.frontmost || bounds.width * bounds.height > best.bounds.width * best.bounds.height) best = item;
    }
    for (const k of [...(n.nodes || []), ...(n.floating_nodes || [])]) walk(k);
  };
  walk(root);
  return best;
}

export async function waylandWindow(target, run = defaultRun) {
  const pids = pidsOf(target);
  const hypr = await run("hyprctl", ["clients", "-j"]);
  if (hypr) {
    const hit = parseHyprClients(hypr, pids);
    if (hit) return hit;
  }
  const sway = await run("swaymsg", ["-t", "get_tree"]);
  if (sway) {
    const hit = parseSwayTree(sway, pids);
    if (hit) return hit;
  }
  return null;
}

const ids = out => (out || "").trim().split(/\s+/).filter(w => /^\d+$/.test(w));
const pidsOf = target => [...new Set([target.pid, ...(target.pids || [])].filter(Number.isInteger))];

// The app's main X11 window: the focused window when it is this app's, else
// the largest visible window of its processes. `cache` ({ wid }) keeps the
// choice while that window lives, so following it costs two xdotool calls.
// -> { wid, bounds, frontmost } | null
export async function x11Window(target, run = defaultRun, cache = null) {
  const pids = pidsOf(target);
  const geometry = async wid => parseXdotoolShell(await run("xdotool", ["getwindowgeometry", "--shell", wid]));
  const active = ids(await run("xdotool", ["getactivewindow"]))[0] || null;
  if (cache?.wid) {
    const b = await geometry(cache.wid);
    if (b) return { wid: cache.wid, bounds: b, frontmost: active === cache.wid };
    cache.wid = null;
  }
  let best = null;
  if (active && pids.includes(Number((await run("xdotool", ["getwindowpid", active]) || "").trim()))) {
    const b = await geometry(active);
    if (b) best = { wid: active, bounds: b };
  }
  if (!best) {
    for (const pid of pids) {
      for (const wid of ids(await run("xdotool", ["search", "--onlyvisible", "--pid", String(pid)]))) {
        const b = await geometry(wid);
        if (b && b.width > 1 && b.height > 1 && (!best || b.width * b.height > best.bounds.width * best.bounds.height)) best = { wid, bounds: b };
      }
    }
  }
  if (!best) return null;
  if (cache) cache.wid = best.wid;
  return { ...best, frontmost: active === best.wid };
}

// Bring the app's window to the front and give it the keyboard (X11 or Wayland).
export async function focusWindow(target, { run = defaultRun, cache = null } = {}) {
  const w = await x11Window(target, run, cache);
  if (w) {
    const out = await run("xdotool", ["windowactivate", "--sync", w.wid], { timeout: 5000 });
    if (out == null) {
      // Some window managers don't do _NET_ACTIVE_WINDOW; the plain X focus is the fallback.
      if ((await run("xdotool", ["windowfocus", "--sync", w.wid], { timeout: 5000 })) == null) return unavailable("the window manager wouldn't bring the window to the front");
    }
    return { ok: true, window: w.wid };
  }
  if (isWayland()) {
    const wl = await waylandWindow(target, run);
    if (wl) {
      if (wl.compositor === "hyprland") {
        const r = await run("hyprctl", ["dispatch", "focuswindow", `address:${wl.wid}`]);
        if (r != null) return { ok: true, window: wl.wid, transport: "wayland" };
      } else if (wl.compositor === "sway") {
        const r = await run("swaymsg", [`[con_id=${wl.wid}]`, "focus"]);
        if (r != null) return { ok: true, window: wl.wid, transport: "wayland" };
      }
    }
  }
  return unavailable("no window to bring to the front (needs xdotool on X11 or hyprctl/swaymsg on Wayland)");
}

// ---- actions -----------------------------------------------------------------

// press · setValue · focus everywhere; type (keystrokes into the control, or
// into whatever has focus when no path is given) and key (a key combination
// such as "ctrl+t") on Linux/X11.
export const ACTION_KINDS = ["press", "setValue", "focus", "type", "key"];
const PATHLESS = new Set(["type", "key"]);
const KEY_COMBO = /^[A-Za-z0-9_]+(\+[A-Za-z0-9_]+)*( [A-Za-z0-9_]+(\+[A-Za-z0-9_]+)*){0,7}$/;

// action: { kind, path:[int], value?, expect?:{ role?, name? } }. `expect` is
// what the caller saw at that path; when the app's controls moved since, the
// action refuses instead of pressing something else. Succeeds only when the
// platform reports it did it.  { ok } | { ok:false, reason, unavailable? }
export async function performAction(target, action, { platform = target?.platform || process.platform, run = defaultRun, helper = null, cache = null, aside = noBar } = {}) {
  if (ownWindows(target)) return unavailable(OWN_WINDOWS);
  if (!ACTION_KINDS.includes(action?.kind)) return { ok: false, reason: `ui action must be one of ${ACTION_KINDS.join(", ")}` };
  const pathless = PATHLESS.has(action.kind) && action.path == null;
  if (!pathless && (!Array.isArray(action.path) || !action.path.every(i => Number.isInteger(i) && i >= 0))) return { ok: false, reason: "ui action needs the element's path" };
  if ((action.kind === "type" || action.kind === "key") && !String(action.value ?? "")) return { ok: false, reason: `ui ${action.kind} needs a value` };
  if (action.kind === "key" && !KEY_COMBO.test(String(action.value))) return { ok: false, reason: 'ui key takes key names joined with +, such as "ctrl+t" or "Return"' };
  // The keystrokes, in each OS's own terms (checked here, before anything runs).
  let keys = null;
  if (PATHLESS.has(action.kind) && platform !== "linux") {
    try { keys = platform === "win32" ? sendKeysFor(action.kind, action.value) : macKeysFor(action.kind, action.value); }
    catch (e) { return { ok: false, reason: e.message }; }
  }
  const expect = action.expect && typeof action.expect === "object" ? { role: action.expect.role ?? null, name: action.expect.name ?? null } : null;
  const axAction = typeof action.axAction === "string" && action.axAction ? action.axAction : null;
  const a = JSON.stringify({ kind: action.kind, path: pathless ? null : action.path, value: action.value == null ? null : String(action.value), ...(axAction && { axAction }), ...(expect && { expect }), ...(keys != null && { keys, host: hostPid() }) });
  const send = () => sendAction(target, action, a, { platform, run, helper, cache });
  return PATHLESS.has(action.kind) ? aside("keys", send) : send();
}

async function sendAction(target, action, a, { platform, run, helper, cache }) {
  const pid = String(target.pid);
  let out;
  if (platform === "darwin") out = helper ? await run(helper, ["act", pid, a]) : await run("osascript", ["-l", "JavaScript", "-e", JXA_ACT, pid, a]);
  else if (platform === "win32") out = await run("powershell", psArgs(winActScript(target.pid, JSON.parse(a))), { timeout: 30000 });
  else {
    const py = await atspiPython(run);
    if (!py) return unavailable("Morse can't use app controls here: no python3 with pyatspi (on Debian or Ubuntu: apt install python3-pyatspi at-spi2-core)");
    out = await run(py, ["-I", "-c", ATSPI_ACT_PY, pid, a]);
  }
  if (out == null) return unavailable(`the ${action.kind} action couldn't be performed through the accessibility layer here`);
  const last = String(out).trim().split(/\r?\n/).pop();
  if (last !== "ok") return { ok: false, reason: `the ${action.kind} action didn't happen: ${String(out).trim().slice(0, 200)}` };
  // macOS and Windows sent the keystrokes from the script itself.
  if (!PATHLESS.has(action.kind) || platform !== "linux") return { ok: true };
  // The control has focus and isn't a password field (the script checked):
  // the keystrokes go to the app's window, through the X server.
  const front = await focusWindow(target, { run, cache });
  if (!front.ok) return front;
  if (front.transport === "wayland") {
    const typed = action.kind === "type"
      ? ((await run("wtype", ["--", String(action.value)], { timeout: 60000 })) ?? (await run("ydotool", ["type", "--", String(action.value)], { timeout: 60000 })))
      : await run("wtype", ["-k", String(action.value)]);
    return typed == null ? unavailable("Wayland keystroke failed (install wtype or ydotool)") : { ok: true };
  }
  const typed = action.kind === "type"
    ? await run("xdotool", ["type", "--clearmodifiers", "--delay", "12", "--", String(action.value)], { timeout: 60000 })
    : await run("xdotool", ["key", "--clearmodifiers", "--", ...String(action.value).split(" ")]);
  return typed == null ? unavailable("xdotool couldn't send the keystrokes") : { ok: true };
}

// ---- capture -----------------------------------------------------------------

// { mime, base64 } of the target window, or { ok:false, unavailable, reason }.
export async function captureWindow(target, { platform = target?.platform || process.platform, run = defaultRun, helper = null, cache = null, readFile = fs.readFile, tmpdir = os.tmpdir() } = {}) {
  if (ownWindows(target)) return unavailable(OWN_WINDOWS);
  const file = path.join(tmpdir, `morse-shot-${process.pid}-${Date.now().toString(36)}.png`);
  try {
    let out = null;
    if (platform === "linux") {
      const w = await x11Window(target, run, cache);
      if (w) {
        out = await run("import", ["-silent", "-window", w.wid, file]);
      } else if (isWayland()) {
        const wl = await waylandWindow(target, run);
        if (!wl) return unavailable("no Wayland window found to capture (needs hyprctl or swaymsg)");
        const { x, y, width, height } = wl.bounds;
        out = await run("grim", ["-g", `${x},${y} ${width}x${height}`, file]);
      } else {
        return unavailable("no X11 window to capture (no display, Wayland, or xdotool missing)");
      }
    } else {
      const b = await windowBounds(target, { platform, run, helper });
      if (!b.ok) return unavailable(`can't capture: ${b.reason}`);
      const { x, y, width, height } = b.bounds;
      if (platform === "darwin") out = await run("screencapture", ["-x", "-t", "png", `-R${x},${y},${width},${height}`, file]);
      else if (platform === "win32") out = await run("powershell", psArgs(winCaptureScript(b.bounds, file)));
    }
    if (out == null) return unavailable(platform === "darwin" ? "screencapture failed (Morse needs the Screen Recording permission)" : "the capture tool failed or isn't installed");
    const buf = await readFile(file).catch(() => null);
    if (!buf || buf.length < 8) return unavailable("the capture produced no image");
    // At most the size the model uses, so it fits what Morse's server takes.
    return fitImage({ mime: "image/png", base64: Buffer.from(buf).toString("base64") }, { platform, run, tmpdir });
  } finally {
    await fs.rm(file, { force: true }).catch(() => {});
  }
}

// ---- keystrokes on macOS and Windows --------------------------------------

// Key names as ui key takes them (the X11 names xdotool uses, and common
// aliases), and modifier names.
const KEY_NAMES = {
  return: "Return", enter: "Return", kp_enter: "Return", escape: "Escape", esc: "Escape", tab: "Tab",
  backspace: "BackSpace", delete: "Delete", del: "Delete", insert: "Insert", home: "Home", end: "End",
  page_up: "Page_Up", prior: "Page_Up", pageup: "Page_Up", page_down: "Page_Down", next: "Page_Down", pagedown: "Page_Down",
  up: "Up", down: "Down", left: "Left", right: "Right", space: "space",
};
const MODS = { ctrl: "ctrl", control: "ctrl", shift: "shift", alt: "alt", option: "alt", super: "cmd", meta: "cmd", cmd: "cmd", command: "cmd" };

// "ctrl+shift+t Return" → [{ mods:["ctrl","shift"], key:"t" }, { mods:[], key:"Return" }]
export function parseKeyCombos(value) {
  return String(value).split(" ").map(combo => {
    const parts = combo.split("+");
    const key = parts.pop();
    const mods = parts.map(m => {
      const v = MODS[m.toLowerCase()];
      if (!v) throw new Error(`ui key: "${m}" isn't a modifier (ctrl, shift, alt, cmd)`);
      return v;
    });
    const named = KEY_NAMES[key.toLowerCase()];
    const fn = /^F([1-9]|1[0-9]|2[0-4])$/i.exec(key);
    if (!named && !fn && key.length !== 1) throw new Error(`ui key: "${key}" isn't a key name Morse knows`);
    return { mods, key: named || (fn ? `F${fn[1]}` : key) };
  });
}

// Windows: the SendKeys string. Characters SendKeys treats specially go in
// braces; Windows has no "cmd" modifier.
const SENDKEYS_NAMED = { Return: "{ENTER}", Escape: "{ESC}", Tab: "{TAB}", BackSpace: "{BACKSPACE}", Delete: "{DELETE}", Insert: "{INSERT}",
  Home: "{HOME}", End: "{END}", Page_Up: "{PGUP}", Page_Down: "{PGDN}", Up: "{UP}", Down: "{DOWN}", Left: "{LEFT}", Right: "{RIGHT}", space: " " };
const sendKeysChar = c => (/[+^%~(){}[\]]/.test(c) ? `{${c}}` : c);
export function sendKeysFor(kind, value) {
  if (kind === "type") return [...String(value).replace(/\r\n?/g, "\n")].map(c => (c === "\n" ? "{ENTER}" : c === "\t" ? "{TAB}" : sendKeysChar(c))).join("");
  return parseKeyCombos(value).map(({ mods, key }) => {
    if (mods.includes("cmd")) throw new Error("ui key: Windows has no cmd/super key Morse can send; use ctrl or alt");
    const pre = mods.map(m => ({ ctrl: "^", shift: "+", alt: "%" }[m])).join("");
    const k = SENDKEYS_NAMED[key] || (/^F\d+$/.test(key) ? `{${key}}` : sendKeysChar(key.length === 1 && pre ? key.toLowerCase() : key));
    return pre ? `${pre}${k.length > 1 && !k.startsWith("{") ? `(${k})` : k}` : k;
  }).join("");
}

// macOS: what System Events sends. type → the text; key → [{ code? | char?, using:[…] }].
const MAC_CODES = { Return: 36, Tab: 48, space: 49, BackSpace: 51, Escape: 53, Delete: 117, Home: 115, End: 119, Page_Up: 116, Page_Down: 121,
  Left: 123, Right: 124, Down: 125, Up: 126, Insert: 114,
  F1: 122, F2: 120, F3: 99, F4: 118, F5: 96, F6: 97, F7: 98, F8: 100, F9: 101, F10: 109, F11: 103, F12: 111 };
export function macKeysFor(kind, value) {
  if (kind === "type") return String(value);
  return parseKeyCombos(value).map(({ mods, key }) => {
    const using = mods.map(m => ({ ctrl: "control down", shift: "shift down", alt: "option down", cmd: "command down" }[m]));
    if (key.length === 1) return { char: key.toLowerCase(), using: key !== key.toLowerCase() && !using.includes("shift down") ? [...using, "shift down"] : using };
    if (MAC_CODES[key] == null) throw new Error(`ui key: "${key}" can't be sent on macOS`);
    return { code: MAC_CODES[key], using };
  });
}

// ---- platform scripts --------------------------------------------------------

export const JXA_PRELUDE = `
function safe(f) { try { return f(); } catch (e) { return null; } }
function proc(pid) {
  var ps = Application("System Events").applicationProcesses.whose({ unixId: pid });
  return ps.length ? ps[0] : null;
}
function win(pid) {
  var p = proc(pid);
  if (!p) return null;
  var ws = p.windows();
  return ws.length ? ws[0] : null;
}`;

export const JXA_TREE = `${JXA_PRELUDE}
// Each Apple Event is slow, so a node's children are read together: one
// attribute of all of them in one call on the collection (el.uiElements.role()
// and so on), not one call per child per attribute.
var GET = {
  role: function (s) { return s.role(); },
  name: function (s) { return s.name(); },
  description: function (s) { return s.description(); },
  identifier: function (s) { return s.attributes.byName("AXIdentifier").value(); },
  subrole: function (s) { return s.subrole(); },
  value: function (s) { return s.value(); },
  position: function (s) { return s.position(); },
  size: function (s) { return s.size(); },
  actions: function (s) { return s.actions.name(); }
};
var secureRe = /SecureTextField/;
function own(el, key) { return safe(function () { return GET[key](el); }); }
// One attribute of el's first n children (of total). The collection call can
// fail (a child without the attribute) or answer for a different number of
// children (they changed between calls); then the children are asked one by
// one, for this attribute only. ask(i) false: child i is not asked (null), and
// the collection call is not made at all.
function every(el, total, n, key, ask) {
  if (!ask) {
    var all = safe(function () { return GET[key](el.uiElements); });
    if (all && all.length === total) return all.slice(0, n);
  }
  var out = [];
  for (var i = 0; i < n; i++) out.push(!ask || ask(i) ? safe(function () { return GET[key](el.uiElements[i]); }) : null);
  return out;
}
function children(el, d) {
  if (d >= ${MAX_DEPTH}) return [];
  var role = safe(function () { return el.uiElements.role(); });
  var total = role ? role.length : (safe(function () { return el.uiElements(); }) || []).length;
  var n = Math.min(total, ${MAX_KIDS});
  if (!n) return [];
  role = role && role.length === total ? role.slice(0, n) : every(el, total, n, "role", function () { return true; });
  var name = every(el, total, n, "name");
  var position = every(el, total, n, "position"), size = every(el, total, n, "size"), actions = every(el, total, n, "actions");
  // Subroles of all the children, past the first n too: the collection call
  // for values below reads every child, so it is only made when none of them
  // is a password field.
  var subAll = safe(function () { return el.uiElements.subrole(); });
  var known = !!subAll && subAll.length === total;
  var subrole = known ? subAll.slice(0, n) : every(el, total, n, "subrole", function () { return true; });
  var unnamed = false, secret = [], anySecret = !known;
  for (var i = 0; i < n; i++) {
    if (!name[i]) unnamed = true;
    secret.push(secureRe.test(String(subrole[i] || "")));
  }
  for (var k = 0; known && k < total; k++) if (secureRe.test(String(subAll[k] || ""))) anySecret = true;
  var description = unnamed ? every(el, total, n, "description") : [];
  var identifier = el.uiElements.attributes ? (safe(function () { return el.uiElements.attributes.byName("AXIdentifier").value(); }) || []) : [];
  // A password field's value is never read: with one among the children (or
  // their subroles unknown), the others are asked one by one.
  var value = every(el, total, n, "value", anySecret ? function (i) { return !secret[i]; } : null);
  var out = [];
  for (var j = 0; j < n; j++) {
    out.push(shape(el.uiElements[j], d + 1, { role: role[j], name: name[j], description: description[j], identifier: identifier[j], subrole: subrole[j],
      value: secret[j] ? null : value[j], position: position[j], size: size[j], actions: actions[j] }));
  }
  return out;
}
function shape(el, d, a) {
  var kids = children(el, d);
  var o = { role: a.role || "unknown",
    title: a.name || a.description || "",
    value: a.value == null ? null : String(a.value),
    frame: a.position && a.size ? { x: a.position[0], y: a.position[1], w: a.size[0], h: a.size[1] } : null,
    subrole: a.subrole || null,
    actions: a.actions || [], children: kids };
  if (a.identifier) o.identifier = String(a.identifier);
  return o;
}
// The window itself, attribute by attribute.
function single(el) {
  var a = { role: own(el, "role"), name: own(el, "name"), identifier: el.attributes ? own(el, "identifier") : null, subrole: own(el, "subrole"), position: own(el, "position"), size: own(el, "size"), actions: own(el, "actions") };
  if (!a.name) a.description = own(el, "description");
  if (!secureRe.test(String(a.subrole || ""))) a.value = own(el, "value");
  return a;
}
function run(argv) { var w = win(Number(argv[0])); return w ? JSON.stringify(shape(w, 0, single(w))) : ""; }`;

// Two answers, as windowBounds picks between them: the first window the app
// shows accessibility (ax), and its front window on screen (screen: layer 0,
// not see-through, from the window server's list, front to back). They are the
// same for most apps, but an app can list a floating panel first, or leave its
// main window out of accessibility entirely.
export const JXA_BOUNDS = `${JXA_PRELUDE}
ObjC.import("CoreGraphics");
function onScreen(pid) {
  var list = safe(function () { return ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo(1 | 16, 0))); }) || [];
  for (var i = 0; i < list.length; i++) {
    var w = list[i], b = w.kCGWindowBounds;
    if (w.kCGWindowOwnerPID === pid && w.kCGWindowLayer === 0 && !(w.kCGWindowAlpha <= 0) && b && b.Width >= 80 && b.Height >= 60) return { x: b.X, y: b.Y, w: b.Width, h: b.Height };
  }
  return null;
}
function run(argv) {
  var pid = Number(argv[0]), w = win(pid), ax = null;
  if (w) { var p = w.position(), s = w.size(); ax = { x: p[0], y: p[1], w: s[0], h: s[1] }; }
  return JSON.stringify({ ax: ax, screen: onScreen(pid) });
}`;

const JXA_ACT = `${JXA_PRELUDE}
// AXFrontmost is true for the process the keys go to, and so for Morse while its
// bar has them, with the app still in front (System Events' frontmost names the
// app). Its focused window doesn't tell: macOS goes on naming the bar after it let go.
function barHasKeys(host) {
  var p = host ? proc(host) : null;
  return !!p && safe(function () { return p.attributes.byName("AXFrontmost").value(); }) === true;
}
function secure(el) { return /SecureTextField/.test(String(safe(function () { return el.subrole(); }) || "")); }
function run(argv) {
  var a = JSON.parse(argv[1]), pid = Number(argv[0]), el = win(pid);
  if (!el) return "no window";
  var steps = a.path || [];
  for (var i = 0; i < steps.length; i++) { var k = el.uiElements(); if (steps[i] >= Math.min(k.length, ${MAX_KIDS})) return "no such element"; el = k[steps[i]]; }
  if (a.path && a.expect) {
    if (a.expect.name != null && String(safe(function () { return el.name(); }) || safe(function () { return el.description(); }) || "") !== a.expect.name) return "the control changed; read the tree again";
    if (a.expect.role != null && String(safe(function () { return el.role(); }) || "").replace(/^AX/, "").toLowerCase() !== a.expect.role) return "the control changed; read the tree again";
  }
  if (a.kind === "press") el.actions.byName(a.axAction || "AXPress").perform();
  else if (a.kind === "setValue") { if (secure(el)) return "refused: a password field"; el.value = a.value; }
  else if (a.kind === "focus") el.focused = true;
  else if (a.kind === "type" || a.kind === "key") {
    var p = proc(pid), se = Application("System Events");
    p.frontmost = true;
    for (var w = 0; w < 20 && !safe(function () { return p.frontmost(); }); w++) delay(0.05);
    if (!safe(function () { return p.frontmost(); })) return "the app's window couldn't be brought to the front; nothing was typed";
    if (a.path) el.focused = true;
    // Morse's bar can hold the keyboard with the app in front: a Return would press its Keep.
    for (var h = 0; h < 20 && barHasKeys(a.host); h++) delay(0.05);
    if (barHasKeys(a.host)) return "Morse's bar still had the keyboard; nothing was typed";
    var f = safe(function () { return p.attributes.byName("AXFocusedUIElement").value(); });
    if ((f && secure(f)) || (a.path && secure(el))) return "refused: Morse doesn't type into password fields";
    // The person may open the bar while this types, so it is looked at again before each piece (a new line on its own).
    var parts = a.kind === "type" ? a.keys.match(/[\\r\\n]|[^\\r\\n]{1,20}/g) : a.keys;
    for (var j = 0; j < parts.length; j++) { var c = parts[j]; if (j && barHasKeys(a.host)) return "Morse's bar took the keyboard, so it stopped typing part of the way";
      if (a.kind === "type") se.keystroke(c); else if (c.code != null) se.keyCode(c.code, { using: c.using }); else se.keystroke(c.char, { using: c.using }); }
  }
  return "ok";
}`;

// Windows: the tree and the actions go through MorseWin (win-uia.js), C#
// that PowerShell compiles once into a DLL in the temp folder and loads from
// there afterwards: UI Automation where an app's UIA provider is real, MSAA
// for classic Win32 controls where UIA sees only bare panes.
const winHelper = (() => {
  let files = null;
  return () => {
    if (files) return files;
    const hash = createHash("sha256").update(WIN_UIA_CS).digest("hex").slice(0, 12);
    const cs = path.join(os.tmpdir(), `morse-win-${hash}.cs`);
    try { if (!existsSync(cs)) writeFileSync(cs, WIN_UIA_CS); } catch {}
    return (files = { cs, dll: path.join(os.tmpdir(), `morse-win-${hash}.dll`) });
  };
})();

const psq = v => String(v ?? "").replace(/'/g, "''");
const psStr = v => (v == null ? "[NullString]::Value" : `'${psq(v)}'`);

function psLoadHelper() {
  const { cs, dll } = winHelper();
  const refs = "UIAutomationClient,UIAutomationTypes,WindowsBase,Accessibility";
  return `$ErrorActionPreference='Stop'
Add-Type -AssemblyName ${refs}
if (-not ('MorseWin' -as [type])) {
  if (-not (Test-Path -LiteralPath '${psq(dll)}')) {
    $tmp = '${psq(dll)}.' + $PID + '.tmp'
    Add-Type -Path '${psq(cs)}' -ReferencedAssemblies ${refs} -OutputAssembly $tmp -OutputType Library
    try { Move-Item -LiteralPath $tmp -Destination '${psq(dll)}' -Force } catch { Remove-Item -LiteralPath $tmp -ErrorAction SilentlyContinue }
  }
  [void][Reflection.Assembly]::LoadFrom('${psq(dll)}')
}
`;
}

// The tree, in parseWinUia's shape. States use the Linux words (focused,
// focusable, showing, disabled, expanded, checked, selected).
export function winUiaTreeScript(pid) {
  return `${psLoadHelper()}[MorseWin]::Tree(${Number(pid)}, ${MAX_DEPTH}, ${MAX_KIDS})`;
}

// One action. press uses what the control offers (UIA: Invoke, else expand or
// collapse, toggle, select; MSAA: its default action). type and key bring the
// app's window to the front, check that it IS in front and that the focused
// control isn't a password field, then send the keys (SendKeys).
export function winActScript(pid, action) {
  const steps = (action.path || []).map(Number).filter(Number.isInteger).join(",");
  const kind = ACTION_KINDS.includes(action.kind) ? action.kind : "none";
  const ex = action.expect || {};
  const act = (k) => `[MorseWin]::Act(${Number(pid)}, [int[]]@(${steps}), '${k}', ${psStr(action.value)}, ${psStr(ex.role)}, ${psStr(ex.name)}, ${MAX_KIDS})`;
  const typing = kind === "type" || kind === "key";
  return `${psLoadHelper()}$p = Get-Process -Id ${Number(pid)}
if ($p.MainWindowHandle -eq [IntPtr]::Zero) { 'the app has no main window'; exit 0 }
${typing ? `Add-Type @"
using System;using System.Runtime.InteropServices;
public class MorseFg{[DllImport("user32.dll")]public static extern IntPtr GetForegroundWindow();
[DllImport("user32.dll")]public static extern bool SetForegroundWindow(IntPtr h);
[DllImport("user32.dll")]public static extern bool ShowWindow(IntPtr h,int c);
[DllImport("user32.dll")]public static extern bool IsIconic(IntPtr h);
[DllImport("user32.dll")]public static extern uint GetWindowThreadProcessId(IntPtr h,out uint p);}
"@
function Front {
  $h = $p.MainWindowHandle
  if ([MorseFg]::IsIconic($h)) { [void][MorseFg]::ShowWindow($h, 9) }
  $fp = 0
  for ($t = 0; $t -lt 3; $t++) {
    [void][MorseFg]::SetForegroundWindow($h)
    if ($t -gt 0) { try { [void](New-Object -ComObject WScript.Shell).AppActivate($p.Id) } catch {} }
    Start-Sleep -Milliseconds 150
    [void][MorseFg]::GetWindowThreadProcessId([MorseFg]::GetForegroundWindow(), [ref]$fp)
    if ($fp -eq $p.Id) { return $true }
  }
  return $false
}
if (-not (Front)) { 'the app window could not be brought to the front; nothing was typed'; exit 0 }
${action.path ? `$r = ${act(kind)}; if ($r -ne 'ok') { $r; exit 0 }; Start-Sleep -Milliseconds 100` : ""}
if ([MorseWin]::FocusSecret($p.MainWindowHandle)) { 'refused: Morse does not type into password fields'; exit 0 }
$fp = 0; [void][MorseFg]::GetWindowThreadProcessId([MorseFg]::GetForegroundWindow(), [ref]$fp)
if ($fp -ne $p.Id) { 'the focus is in another app; nothing was typed'; exit 0 }
Add-Type -AssemblyName System.Windows.Forms
[System.Windows.Forms.SendKeys]::SendWait('${psq(action.keys)}')
'ok'` : `${act(kind)}`}`;
}

export function winBoundsScript(pid) {
  return `Add-Type @"
using System;using System.Runtime.InteropServices;public class R{[DllImport("user32.dll")]public static extern bool GetWindowRect(IntPtr h,out RECT r);public struct RECT{public int Left,Top,Right,Bottom;}}
"@;$p=Get-Process -Id ${Number(pid)};$r=New-Object R+RECT;[void][R]::GetWindowRect($p.MainWindowHandle,[ref]$r);"Left=$($r.Left) Top=$($r.Top) Right=$($r.Right) Bottom=$($r.Bottom)"`;
}

function winCaptureScript({ x, y, width, height }, file) {
  const f = String(file).replace(/'/g, "''");
  return `Add-Type -AssemblyName System.Drawing
$b = New-Object System.Drawing.Bitmap ${Number(width)}, ${Number(height)}
$g = [System.Drawing.Graphics]::FromImage($b)
$g.CopyFromScreen(${Number(x)}, ${Number(y)}, 0, 0, $b.Size)
$b.Save('${f}', [System.Drawing.Imaging.ImageFormat]::Png)
'ok'`;
}

const ATSPI_PRELUDE = `import sys, json
try:
    import pyatspi
except Exception:
    sys.exit(1)
pid = int(sys.argv[1])
app = None
for a in pyatspi.Registry.getDesktop(0):
    try:
        if a is not None and a.get_process_id() == pid:
            app = a
            break
    except Exception:
        pass
S = pyatspi
STATES = [("focused", S.STATE_FOCUSED), ("focusable", S.STATE_FOCUSABLE), ("showing", S.STATE_SHOWING),
          ("editable", S.STATE_EDITABLE), ("checked", S.STATE_CHECKED), ("selected", S.STATE_SELECTED),
          ("expanded", S.STATE_EXPANDED), ("disabled", None)]
def secret(a):
    try:
        return a.getRole() == S.ROLE_PASSWORD_TEXT
    except Exception:
        return False
`;

const ATSPI_TREE_PY = `${ATSPI_PRELUDE}
lim = json.loads(sys.argv[2]) if len(sys.argv) > 2 else {}
MAXD, MAXK, budget = lim.get("depth", 40), lim.get("kids", 200), [lim.get("nodes", 5000)]
def states(a):
    try:
        st = a.getState()
    except Exception:
        return []
    out = [n for n, s in STATES if s is not None and st.contains(s)]
    if not st.contains(S.STATE_SENSITIVE) and not st.contains(S.STATE_ENABLED):
        out.append("disabled")
    return out
def node(a, d):
    budget[0] -= 1
    try:
        ex = a.queryComponent().getExtents(0)
        extents = [ex.x, ex.y, ex.width, ex.height]
    except Exception:
        extents = None
    try:
        act = a.queryAction()
        actions = [act.getName(i) for i in range(act.nActions)]
    except Exception:
        actions = []
    hidden = secret(a)
    value = None
    if not hidden:
        try:
            value = a.queryValue().currentValue
        except Exception:
            try:
                t = a.queryText()
                value = t.getText(0, min(t.characterCount, 200)) if t.characterCount else None
            except Exception:
                pass
    kids = []
    if d < MAXD:
        for i in range(min(a.childCount, MAXK)):
            if budget[0] <= 0:
                break
            try:
                c = a.getChildAtIndex(i)
            except Exception:
                c = None
            kids.append(node(c, d + 1) if c is not None else {"role": "unknown", "name": "", "children": []})
    acc_id = None
    try:
        if hasattr(a, "get_accessible_id"):
            acc_id = a.get_accessible_id() or None
        if not acc_id:
            attrs = dict(x.split(":", 1) for x in (a.getAttributes() or []) if ":" in x)
            acc_id = attrs.get("id") or attrs.get("accessible-id") or None
    except Exception:
        acc_id = None
    n = {"role": a.getRoleName(), "name": a.name or "", "value": value, "extents": extents, "actions": actions, "states": states(a), "children": kids}
    if acc_id:
        n["id"] = acc_id
    if hidden:
        n["secret"] = True
    return n
print(json.dumps(node(app, 0)) if app is not None else "")`;

// The action script. For type/key it only gets the control ready (focused, not
// a password field) and says "ok"; the keystrokes themselves go through X11.
const ATSPI_ACT_PY = `${ATSPI_PRELUDE}
if app is None:
    print("this app isn't on the accessibility bus"); sys.exit(0)
a = json.loads(sys.argv[2])
k = a["kind"]
def focused(n, d=0):
    try:
        if n.getState().contains(S.STATE_FOCUSED):
            return n
    except Exception:
        return None
    if d > 40:
        return None
    for i in range(min(n.childCount, 200)):
        try:
            f = focused(n.getChildAtIndex(i), d + 1)
        except Exception:
            f = None
        if f is not None:
            return f
    return None
e = app
if a.get("path") is not None:
    for i in a["path"]:
        if i >= e.childCount:
            print("no such element; read the tree again"); sys.exit(0)
        e = e.getChildAtIndex(i)
        if e is None:
            print("no such element; read the tree again"); sys.exit(0)
    x = a.get("expect") or {}
    if (x.get("role") is not None and e.getRoleName() != x["role"]) or (x.get("name") is not None and (e.name or "") != x["name"]):
        print("the control at that path changed (%s %r); read the tree again" % (e.getRoleName(), e.name or "")); sys.exit(0)
elif k in ("type", "key"):
    e = focused(app)
if k == "press":
    try:
        act = e.queryAction()
    except Exception:
        print("not pressable"); sys.exit(0)
    if act.nActions < 1:
        print("not pressable"); sys.exit(0)
    names = [act.getName(i) for i in range(act.nActions)]
    pick = 0
    for want in ("press", "click", "activate", "jump", "toggle", "open", "doDefault"):
        if want in names:
            pick = names.index(want)
            break
    if not act.doAction(pick):
        print("the app refused the %s action" % names[pick]); sys.exit(0)
elif k == "setValue":
    if secret(e):
        print("refused: Morse doesn't fill password fields"); sys.exit(0)
    try:
        e.queryEditableText().setTextContents(a["value"] or "")
    except Exception:
        e.queryValue().currentValue = float(a["value"])
elif k == "focus":
    if not e.queryComponent().grabFocus():
        print("the app wouldn't give that control focus"); sys.exit(0)
elif k in ("type", "key"):
    if e is not None and a.get("path") is not None:
        try:
            e.queryComponent().grabFocus()
        except Exception:
            pass
    if e is not None and secret(e):
        print("refused: Morse doesn't type into password fields"); sys.exit(0)
print("ok")`;

// ---- readiness (for `morse doctor`) -----------------------------------------

// What the Linux path needs and whether this machine has it, in plain words.
// rows: [{ label, ok: true|false|null, text }]. Only reads; it never turns
// anything on.
export async function linuxReadiness({ run = defaultRun, env = process.env } = {}) {
  const rows = [];
  const row = (label, ok, text) => rows.push({ label, ok, text });
  const sh = (file, args, o = {}) => run(file, args, { ...o, env });
  const has = async bin => !!(await sh("/bin/sh", ["-c", `command -v ${bin}`]))?.trim();
  if (!env.DISPLAY) {
    row("app windows", false, env.WAYLAND_DISPLAY
      ? "This desktop is Wayland-only, which hides other apps' windows. Morse needs an X11 or XWayland session to find and draw over app windows."
      : "No desktop session (DISPLAY isn't set), so Morse can't see app windows.");
  }
  const xdo = await has("xdotool");
  row("xdotool", xdo || null, xdo ? "installed (finds app windows, types and presses keys)"
    : "not installed, so Morse can't find app windows or type into them. To add it: sudo apt install xdotool");
  const py = await atspiPython(run);
  row("app controls", py ? true : null, py ? `pyatspi found (${py})`
    : "pyatspi isn't installed, so Morse can't read or press app buttons and menus. To add it: sudo apt install python3-pyatspi at-spi2-core");
  const dbus = await has("dbus-send");
  if (dbus && env.DBUS_SESSION_BUS_ADDRESS !== "disabled:") {
    const bus = await sh("dbus-send", ["--session", "--print-reply", "--dest=org.a11y.Bus", "/org/a11y/bus", "org.a11y.Bus.GetAddress"], { timeout: 4000 });
    if (!bus) row("accessibility", null, "No accessibility bus in this desktop session, so apps don't publish their controls. It comes with at-spi2-core and starts with the desktop.");
    else {
      const on = await sh("dbus-send", ["--session", "--print-reply", "--dest=org.a11y.Bus", "/org/a11y/bus", "org.freedesktop.DBus.Properties.Get", "string:org.a11y.Status", "string:IsEnabled"], { timeout: 4000 });
      const enabled = /boolean true/.test(on || "");
      row("accessibility", enabled ? true : null, enabled ? "running, and accessibility is on"
        : "running, but accessibility is off, so many apps hide their controls. Turn it on in your desktop's accessibility settings (on GNOME: gsettings set org.gnome.desktop.interface toolkit-accessibility true). Chromium-based apps also show their controls when started with --force-renderer-accessibility.");
    }
  } else row("accessibility", null, "Couldn't check: no session D-Bus (dbus-send missing, or Morse isn't running in your desktop session).");
  const shot = await has("import");
  row("screenshots", shot || null, shot ? "ImageMagick's import (captures app windows)" : "not available. To add it: sudo apt install imagemagick");
  return rows;
}
