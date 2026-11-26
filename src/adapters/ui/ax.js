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

const MAX_DEPTH = 6, MAX_KIDS = 40;            // macOS / Windows scripts (each step is slow there)
const LINUX_LIMITS = { depth: 40, kids: 200, nodes: 5000 };   // AT-SPI is fast; browsers nest deep

export const defaultRun = (file, args, { timeout = 15000, env } = {}) => new Promise(resolve => {
  execFile(file, args, { encoding: "utf8", timeout, windowsHide: true, maxBuffer: 32 << 20, ...(env && { env }) }, (err, out) => resolve(err ? null : out));
});

const unavailable = reason => ({ ok: false, unavailable: true, reason });

// ---- normalisers (pure) ----------------------------------------------------

function normalise(v, pick) {
  if (!v || typeof v !== "object") return null;
  const walk = (n, p) => {
    const kids = (pick.children(n) || []).slice(0, LINUX_LIMITS.kids);
    const secret = !!pick.secret?.(n);
    const states = pick.states?.(n);
    return {
      id: JSON.stringify(p),
      role: pick.role(n),
      name: String(pick.name(n) ?? ""),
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

// macOS: { role:"AXButton", title|AXTitle|name|AXDescription, value|AXValue, frame|AXFrame, actions|AXActions, children|AXChildren }
export function parseMacAx(input) {
  return normalise(json(input), {
    role: n => stripAx(n.role || n.AXRole || "unknown"),
    name: n => n.title ?? n.AXTitle ?? n.name ?? n.AXDescription ?? "",
    value: n => n.value ?? n.AXValue,
    bounds: n => frameOf(n.frame || n.AXFrame),
    actions: n => (n.actions || n.AXActions || []).map(stripAx),
    secret: n => /SecureTextField/.test(String(n.subrole || n.AXSubrole || "")),
    children: n => n.children || n.AXChildren,
  });
}

// Windows UIA: { ControlType:"ControlType.Button", Name, Value, BoundingRectangle:[x,y,w,h], Patterns, Children }
export function parseWinUia(input) {
  return normalise(json(input), {
    role: n => String(n.ControlType || "unknown").replace(/^ControlType\./, "").replace(/ControlType$/, ""),
    name: n => n.Name ?? "",
    value: n => n.Value,
    bounds: n => rect4(n.BoundingRectangle),
    actions: n => n.Patterns,
    secret: n => n.IsPassword === true,
    children: n => n.Children,
  });
}

// AT-SPI2 (our pyatspi dump): { role, name, value, extents:[x,y,w,h], actions, states, secret, children }
export function parseAtspi(input) {
  return normalise(json(input), {
    role: n => n.role || "unknown",
    name: n => n.name ?? "",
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
  const pid = String(target.pid);
  if (platform === "darwin") {
    const out = helper ? await run(helper, ["tree", pid]) : await run("osascript", ["-l", "JavaScript", "-e", JXA_TREE, pid]);
    const tree = out ? parseMacAx(out) : null;
    return tree ? { ok: true, tree, source: helper ? "mac-ax-helper" : "mac-system-events" }
      : unavailable("couldn't read this app's accessibility tree; Morse needs the Accessibility permission (System Settings > Privacy & Security > Accessibility), and the app needs a window");
  }
  if (platform === "win32") {
    const out = await run("powershell", ["-NoProfile", "-NonInteractive", "-Command", winUiaTreeScript(target.pid)]);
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

// Nodes whose name/value/role contains `text` (case-insensitive substring).
// An exact name match comes first, then what is on screen, then the rest, in
// tree order: "New Tab" finds the button called that before a tab whose title
// mentions it, and a visible control before a hidden one of the same name.
export function findNodes(tree, text, { role = null, limit = 50 } = {}) {
  const needle = String(text ?? "").toLowerCase();
  const hits = [];
  const walk = n => {
    const hay = `${n.name}\n${n.value ?? ""}\n${n.role}`.toLowerCase();
    if ((!needle || hay.includes(needle)) && (!role || n.role.toLowerCase() === String(role).toLowerCase())) {
      hits.push({ id: n.id, role: n.role, name: n.name, value: n.value, path: n.path, bounds: n.bounds, actions: n.actions,
        ...(n.states ? { states: n.states } : {}), ...(n.secret ? { secret: true } : {}) });
    }
    n.children.forEach(walk);
  };
  if (tree) walk(tree);
  const rank = h => (needle && h.name.toLowerCase() === needle ? 0 : 2) + (!h.states || h.states.includes("showing") ? 0 : 1);
  return hits.map((h, i) => [rank(h), i, h]).sort((a, b) => a[0] - b[0] || a[1] - b[1]).slice(0, limit).map(x => x[2]);
}

// ---- window bounds -----------------------------------------------------------

// { ok, bounds } | { ok:false, unavailable, reason }
export async function windowBounds(target, { platform = target?.platform || process.platform, run = defaultRun, helper = null, cache = null } = {}) {
  const pid = String(target.pid);
  if (platform === "darwin") {
    const out = helper ? await run(helper, ["bounds", pid]) : await run("osascript", ["-l", "JavaScript", "-e", JXA_BOUNDS, pid]);
    const b = out ? frameOf(json(out)) : null;
    return b ? { ok: true, bounds: b } : unavailable("couldn't read the window's position (Accessibility permission, or no window)");
  }
  if (platform === "win32") {
    const b = parseWinRect(await run("powershell", ["-NoProfile", "-NonInteractive", "-Command", winBoundsScript(target.pid)]));
    return b ? { ok: true, bounds: b } : unavailable("couldn't read the window's rectangle (no main window?)");
  }
  const w = await x11Window(target, run, cache);
  return w ? { ok: true, bounds: w.bounds, window: w.wid, frontmost: w.frontmost }
    : unavailable("no X11 window for this app: it has no visible window, the desktop is Wayland-only, or xdotool isn't installed");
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

// Bring the app's window to the front and give it the keyboard (X11).
export async function focusWindow(target, { run = defaultRun, cache = null } = {}) {
  const w = await x11Window(target, run, cache);
  if (!w) return unavailable("no X11 window to bring to the front (no display, Wayland, or xdotool missing)");
  const out = await run("xdotool", ["windowactivate", "--sync", w.wid], { timeout: 5000 });
  if (out == null) {
    // Some window managers don't do _NET_ACTIVE_WINDOW; the plain X focus is the fallback.
    if ((await run("xdotool", ["windowfocus", "--sync", w.wid], { timeout: 5000 })) == null) return unavailable("the window manager wouldn't bring the window to the front");
  }
  return { ok: true, window: w.wid };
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
export async function performAction(target, action, { platform = target?.platform || process.platform, run = defaultRun, helper = null, cache = null } = {}) {
  if (!ACTION_KINDS.includes(action?.kind)) return { ok: false, reason: `ui action must be one of ${ACTION_KINDS.join(", ")}` };
  const pathless = PATHLESS.has(action.kind) && action.path == null;
  if (!pathless && (!Array.isArray(action.path) || !action.path.every(i => Number.isInteger(i) && i >= 0))) return { ok: false, reason: "ui action needs the element's path" };
  if ((action.kind === "type" || action.kind === "key") && !String(action.value ?? "")) return { ok: false, reason: `ui ${action.kind} needs a value` };
  if (action.kind === "key" && !KEY_COMBO.test(String(action.value))) return { ok: false, reason: 'ui key takes key names joined with +, such as "ctrl+t" or "Return"' };
  if (PATHLESS.has(action.kind) && platform !== "linux") return unavailable(`${action.kind} isn't available on this OS yet; use setValue or press`);
  const expect = action.expect && typeof action.expect === "object" ? { role: action.expect.role ?? null, name: action.expect.name ?? null } : null;
  const a = JSON.stringify({ kind: action.kind, path: pathless ? null : action.path, value: action.value == null ? null : String(action.value), ...(expect && { expect }) });
  const pid = String(target.pid);
  let out;
  if (platform === "darwin") out = helper ? await run(helper, ["act", pid, a]) : await run("osascript", ["-l", "JavaScript", "-e", JXA_ACT, pid, a]);
  else if (platform === "win32") out = await run("powershell", ["-NoProfile", "-NonInteractive", "-Command", winActScript(target.pid, JSON.parse(a))]);
  else {
    const py = await atspiPython(run);
    if (!py) return unavailable("Morse can't use app controls here: no python3 with pyatspi (on Debian or Ubuntu: apt install python3-pyatspi at-spi2-core)");
    out = await run(py, ["-I", "-c", ATSPI_ACT_PY, pid, a]);
  }
  if (out == null) return unavailable(`the ${action.kind} action couldn't be performed through the accessibility layer here`);
  const last = String(out).trim().split(/\r?\n/).pop();
  if (last !== "ok") return { ok: false, reason: `the ${action.kind} action didn't happen: ${String(out).trim().slice(0, 200)}` };
  if (!PATHLESS.has(action.kind)) return { ok: true };
  // The control has focus and isn't a password field (the script checked):
  // the keystrokes go to the app's window, through the X server.
  const front = await focusWindow(target, { run, cache });
  if (!front.ok) return front;
  const typed = action.kind === "type"
    ? await run("xdotool", ["type", "--clearmodifiers", "--delay", "12", "--", String(action.value)], { timeout: 60000 })
    : await run("xdotool", ["key", "--clearmodifiers", "--", ...String(action.value).split(" ")]);
  return typed == null ? unavailable("xdotool couldn't send the keystrokes") : { ok: true };
}

// ---- capture -----------------------------------------------------------------

// { mime, base64 } of the target window, or { ok:false, unavailable, reason }.
export async function captureWindow(target, { platform = target?.platform || process.platform, run = defaultRun, helper = null, cache = null, readFile = fs.readFile, tmpdir = os.tmpdir() } = {}) {
  const file = path.join(tmpdir, `morse-shot-${process.pid}-${Date.now().toString(36)}.png`);
  try {
    let out = null;
    if (platform === "linux") {
      const w = await x11Window(target, run, cache);
      if (!w) return unavailable("no X11 window to capture (no display, Wayland, or xdotool missing)");
      out = await run("import", ["-silent", "-window", w.wid, file]);
    } else {
      const b = await windowBounds(target, { platform, run, helper });
      if (!b.ok) return unavailable(`can't capture: ${b.reason}`);
      const { x, y, width, height } = b.bounds;
      if (platform === "darwin") out = await run("screencapture", ["-x", "-t", "png", `-R${x},${y},${width},${height}`, file]);
      else if (platform === "win32") out = await run("powershell", ["-NoProfile", "-NonInteractive", "-Command", winCaptureScript(b.bounds, file)]);
    }
    if (out == null) return unavailable(platform === "darwin" ? "screencapture failed (Morse needs the Screen Recording permission)" : "the capture tool failed or isn't installed");
    const buf = await readFile(file).catch(() => null);
    if (!buf || buf.length < 8) return unavailable("the capture produced no image");
    return { mime: "image/png", base64: Buffer.from(buf).toString("base64") };
  } finally {
    await fs.rm(file, { force: true }).catch(() => {});
  }
}

// ---- platform scripts --------------------------------------------------------

const JXA_PRELUDE = `
function safe(f) { try { return f(); } catch (e) { return null; } }
function win(pid) {
  var ps = Application("System Events").applicationProcesses.whose({ unixId: pid });
  if (!ps.length) return null;
  var ws = ps[0].windows();
  return ws.length ? ws[0] : null;
}`;

const JXA_TREE = `${JXA_PRELUDE}
function node(el, d) {
  var pos = safe(function () { return el.position(); }), size = safe(function () { return el.size(); });
  var kids = d < ${MAX_DEPTH} ? (safe(function () { return el.uiElements(); }) || []).slice(0, ${MAX_KIDS}).map(function (k) { return node(k, d + 1); }) : [];
  var secure = /SecureTextField/.test(String(safe(function () { return el.subrole(); }) || ""));
  var v = secure ? null : safe(function () { return el.value(); });
  return { role: safe(function () { return el.role(); }) || "unknown",
    title: safe(function () { return el.name(); }) || safe(function () { return el.description(); }) || "",
    value: v == null ? null : String(v),
    frame: pos && size ? { x: pos[0], y: pos[1], w: size[0], h: size[1] } : null,
    subrole: safe(function () { return el.subrole(); }) || null,
    actions: safe(function () { return el.actions.name(); }) || [], children: kids };
}
function run(argv) { var w = win(Number(argv[0])); return w ? JSON.stringify(node(w, 0)) : ""; }`;

const JXA_BOUNDS = `${JXA_PRELUDE}
function run(argv) { var w = win(Number(argv[0])); if (!w) return ""; var p = w.position(), s = w.size(); return JSON.stringify({ x: p[0], y: p[1], w: s[0], h: s[1] }); }`;

const JXA_ACT = `${JXA_PRELUDE}
function run(argv) {
  var a = JSON.parse(argv[1]), el = win(Number(argv[0]));
  if (!el) return "no window";
  for (var i = 0; i < a.path.length; i++) { var k = el.uiElements(); if (a.path[i] >= Math.min(k.length, ${MAX_KIDS})) return "no such element"; el = k[a.path[i]]; }
  if (a.expect && ((a.expect.name != null && String(safe(function () { return el.name(); }) || safe(function () { return el.description(); }) || "") !== a.expect.name))) return "the control changed; read the tree again";
  if (a.kind === "press") el.actions.byName("AXPress").perform();
  else if (a.kind === "setValue") { if (/SecureTextField/.test(String(safe(function () { return el.subrole(); }) || ""))) return "refused: a password field"; el.value = a.value; }
  else if (a.kind === "focus") el.focused = true;
  return "ok";
}`;

const PS_UIA_PRELUDE = pid => `$ErrorActionPreference='Stop'
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
$p = Get-Process -Id ${Number(pid)}
if ($p.MainWindowHandle -eq [IntPtr]::Zero) { exit 2 }
$root = [System.Windows.Automation.AutomationElement]::FromHandle($p.MainWindowHandle)
$walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
function Kids($e) { $out = @(); $c = $walker.GetFirstChild($e); while ($c -ne $null -and $out.Count -lt ${MAX_KIDS}) { $out += $c; $c = $walker.GetNextSibling($c) }; return ,$out }
`;

export function winUiaTreeScript(pid) {
  return `${PS_UIA_PRELUDE(pid)}
function N($e, $d) {
  $c = $e.Current; $r = $c.BoundingRectangle
  $v = $null; if (-not $c.IsPassword) { try { $v = $e.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern).Current.Value } catch {} }
  $b = $null; if (-not $r.IsEmpty) { $b = @($r.X, $r.Y, $r.Width, $r.Height) }
  $kids = @(); if ($d -lt ${MAX_DEPTH}) { foreach ($k in (Kids $e)) { $kids += ,(N $k ($d + 1)) } }
  $pats = @($e.GetSupportedPatterns() | ForEach-Object { $_.ProgrammaticName -replace 'PatternIdentifiers\\.Pattern$','' })
  [ordered]@{ ControlType = $c.ControlType.ProgrammaticName; Name = $c.Name; Value = $v; IsPassword = $c.IsPassword; BoundingRectangle = $b; Patterns = $pats; Children = $kids }
}
N $root 0 | ConvertTo-Json -Depth 40 -Compress`;
}

export function winActScript(pid, action) {
  const steps = (action.path || []).map(Number).filter(Number.isInteger).join(",");
  const value = String(action.value ?? "").replace(/'/g, "''");
  const kind = ACTION_KINDS.includes(action.kind) ? action.kind : "none";
  return `${PS_UIA_PRELUDE(pid)}
$e = $root
foreach ($i in @(${steps})) { $k = Kids $e; if ($i -ge $k.Count) { 'no such element'; exit 0 }; $e = $k[$i] }
switch ('${kind}') {
  'press'    { $e.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke() }
  'setValue' { if ($e.Current.IsPassword) { 'refused: a password field'; exit 0 }; $e.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern).SetValue('${value}') }
  'focus'    { $e.SetFocus() }
  default    { 'unknown action'; exit 0 }
}
'ok'`;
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
    n = {"role": a.getRoleName(), "name": a.name or "", "value": value, "extents": extents, "actions": actions, "states": states(a), "children": kids}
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
