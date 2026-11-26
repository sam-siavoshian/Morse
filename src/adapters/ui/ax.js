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
//   Linux    AT-SPI2 through pyatspi, where a desktop session provides it;
//            window bounds and capture through X11 (xdotool, ImageMagick).
//
// Everything is async and takes an injectable `run(file, args)` -> stdout|null,
// so the parsers and the flow are tested against recorded output on any
// machine. Only the Linux tools can be exercised on Linux CI; the macOS and
// Windows scripts are not run in this repository's tests.
//
// Normalised node: { id, role, name, value?, bounds?, actions, path:[int], children }
// where id is JSON.stringify(path) — what ui_act takes back as `element`.

import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

const MAX_DEPTH = 6, MAX_KIDS = 40;

export const defaultRun = (file, args, { timeout = 15000 } = {}) => new Promise(resolve => {
  execFile(file, args, { encoding: "utf8", timeout, windowsHide: true, maxBuffer: 32 << 20 }, (err, out) => resolve(err ? null : out));
});

const unavailable = reason => ({ ok: false, unavailable: true, reason });

// ---- normalisers (pure) ----------------------------------------------------

function normalise(v, pick) {
  if (!v || typeof v !== "object") return null;
  const walk = (n, p) => {
    const kids = (pick.children(n) || []).slice(0, MAX_KIDS);
    return {
      id: JSON.stringify(p),
      role: pick.role(n),
      name: String(pick.name(n) ?? ""),
      ...(pick.value(n) != null ? { value: String(pick.value(n)) } : {}),
      bounds: pick.bounds(n),
      actions: (pick.actions(n) || []).map(String),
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
    children: n => n.Children,
  });
}

// AT-SPI2 (our pyatspi dump): { role, name, value, extents:[x,y,w,h], actions, children }
export function parseAtspi(input) {
  return normalise(json(input), {
    role: n => n.role || "unknown",
    name: n => n.name ?? "",
    value: n => n.value,
    bounds: n => rect4(n.extents),
    actions: n => n.actions,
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
  const out = await run("python3", ["-I", "-c", ATSPI_TREE_PY, pid]);
  const tree = out && out.trim() ? parseAtspi(out) : null;
  return tree ? { ok: true, tree, source: "at-spi2" }
    : unavailable("no AT-SPI2 accessibility tree for this app (needs a desktop session with accessibility on, and python3 with pyatspi)");
}

// A node by path, or null.
export function nodeAt(tree, p) {
  let n = tree;
  for (const i of p || []) { n = n?.children?.[i]; if (!n) return null; }
  return n;
}

// Nodes whose name/value/role contains `text` (case-insensitive substring).
export function findNodes(tree, text, { role = null, limit = 50 } = {}) {
  const needle = String(text ?? "").toLowerCase();
  const out = [];
  const walk = n => {
    if (out.length >= limit) return;
    const hay = `${n.name}\n${n.value ?? ""}\n${n.role}`.toLowerCase();
    if ((!needle || hay.includes(needle)) && (!role || n.role.toLowerCase() === String(role).toLowerCase())) {
      out.push({ id: n.id, role: n.role, name: n.name, value: n.value, path: n.path, bounds: n.bounds, actions: n.actions });
    }
    n.children.forEach(walk);
  };
  if (tree) walk(tree);
  return out;
}

// ---- window bounds -----------------------------------------------------------

// { ok, bounds } | { ok:false, unavailable, reason }
export async function windowBounds(target, { platform = target?.platform || process.platform, run = defaultRun, helper = null } = {}) {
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
  const wid = await x11Window(target.pid, run);
  const b = wid ? parseXdotoolShell(await run("xdotool", ["getwindowgeometry", "--shell", wid])) : null;
  return b ? { ok: true, bounds: b } : unavailable("no X11 window for this process (no display, Wayland, or xdotool missing)");
}

async function x11Window(pid, run) {
  const out = await run("xdotool", ["search", "--onlyvisible", "--pid", String(pid)]);
  return (out || "").trim().split(/\s+/).filter(Boolean)[0] || null;
}

// ---- actions -----------------------------------------------------------------

export const ACTION_KINDS = ["press", "setValue", "focus"];

// action: { kind: press|setValue|focus, path:[int], value? }. Succeeds only when
// the platform script reports it did it.  { ok } | { ok:false, reason, unavailable? }
export async function performAction(target, action, { platform = target?.platform || process.platform, run = defaultRun, helper = null } = {}) {
  if (!ACTION_KINDS.includes(action?.kind)) return { ok: false, reason: `ui action must be one of ${ACTION_KINDS.join(", ")}` };
  if (!Array.isArray(action.path) || !action.path.every(i => Number.isInteger(i) && i >= 0)) return { ok: false, reason: "ui action needs the element's path" };
  const a = JSON.stringify({ kind: action.kind, path: action.path, value: action.value == null ? null : String(action.value) });
  const pid = String(target.pid);
  let out;
  if (platform === "darwin") out = helper ? await run(helper, ["act", pid, a]) : await run("osascript", ["-l", "JavaScript", "-e", JXA_ACT, pid, a]);
  else if (platform === "win32") out = await run("powershell", ["-NoProfile", "-NonInteractive", "-Command", winActScript(target.pid, JSON.parse(a))]);
  else out = await run("python3", ["-I", "-c", ATSPI_ACT_PY, pid, a]);
  if (out == null) return unavailable(`the ${action.kind} action couldn't be performed through the accessibility layer here`);
  return String(out).trim().split(/\r?\n/).pop() === "ok" ? { ok: true } : { ok: false, reason: `the ${action.kind} action didn't happen: ${String(out).trim().slice(0, 200)}` };
}

// ---- capture -----------------------------------------------------------------

// { mime, base64 } of the target window, or { ok:false, unavailable, reason }.
export async function captureWindow(target, { platform = target?.platform || process.platform, run = defaultRun, helper = null, readFile = fs.readFile, tmpdir = os.tmpdir() } = {}) {
  const file = path.join(tmpdir, `morse-shot-${process.pid}-${Date.now().toString(36)}.png`);
  try {
    let out = null;
    if (platform === "linux") {
      const wid = await x11Window(target.pid, run);
      if (!wid) return unavailable("no X11 window to capture (no display, Wayland, or xdotool missing)");
      out = await run("import", ["-window", wid, file]);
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
  var v = safe(function () { return el.value(); });
  return { role: safe(function () { return el.role(); }) || "unknown",
    title: safe(function () { return el.name(); }) || safe(function () { return el.description(); }) || "",
    value: v == null ? null : String(v),
    frame: pos && size ? { x: pos[0], y: pos[1], w: size[0], h: size[1] } : null,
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
  if (a.kind === "press") el.actions.byName("AXPress").perform();
  else if (a.kind === "setValue") el.value = a.value;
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
  $v = $null; try { $v = $e.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern).Current.Value } catch {}
  $b = $null; if (-not $r.IsEmpty) { $b = @($r.X, $r.Y, $r.Width, $r.Height) }
  $kids = @(); if ($d -lt ${MAX_DEPTH}) { foreach ($k in (Kids $e)) { $kids += ,(N $k ($d + 1)) } }
  $pats = @($e.GetSupportedPatterns() | ForEach-Object { $_.ProgrammaticName -replace 'PatternIdentifiers\\.Pattern$','' })
  [ordered]@{ ControlType = $c.ControlType.ProgrammaticName; Name = $c.Name; Value = $v; BoundingRectangle = $b; Patterns = $pats; Children = $kids }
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
  'setValue' { $e.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern).SetValue('${value}') }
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
`;

const ATSPI_TREE_PY = `${ATSPI_PRELUDE}
def node(a, d):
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
    value = None
    try:
        value = a.queryValue().currentValue
    except Exception:
        try:
            t = a.queryText()
            value = t.getText(0, min(t.characterCount, 200))
        except Exception:
            pass
    kids = [node(a.getChildAtIndex(i), d + 1) for i in range(min(a.childCount, ${MAX_KIDS}))] if d < ${MAX_DEPTH} else []
    return {"role": a.getRoleName(), "name": a.name, "value": value, "extents": extents, "actions": actions, "children": kids}
print(json.dumps(node(app, 0)) if app is not None else "")`;

const ATSPI_ACT_PY = `${ATSPI_PRELUDE}
if app is None:
    print("no such app"); sys.exit(0)
a = json.loads(sys.argv[2])
e = app
for i in a["path"]:
    if i >= min(e.childCount, ${MAX_KIDS}):
        print("no such element"); sys.exit(0)
    e = e.getChildAtIndex(i)
k = a["kind"]
if k == "press":
    act = e.queryAction()
    if act.nActions < 1:
        print("not pressable"); sys.exit(0)
    act.doAction(0)
elif k == "setValue":
    try:
        e.queryEditableText().setTextContents(a["value"] or "")
    except Exception:
        e.queryValue().currentValue = float(a["value"])
elif k == "focus":
    e.queryComponent().grabFocus()
print("ok")`;
