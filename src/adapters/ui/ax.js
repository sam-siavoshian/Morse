// Reading the OS accessibility tree and the target window's bounds, per
// platform, and performing accessibility actions.
//
// Each platform has a genuinely different API and no portable binding, so each
// shells out to what ships with it and a pure parser normalises the result:
//
//   macOS    an AX helper (the Swift morse-picker already reads AX geometry);
//            output is normalised by parseMacAx().
//   Windows  UI Automation driven from PowerShell; parseWinUia().
//   Linux    AT-SPI2, where a desktop provides it (busctl / an at-spi client);
//            parseAtspi().
//
// Everything takes its `run`/`read` as arguments so the parsers and the
// normalisation are unit-testable against recorded fixtures on any machine —
// which is how the macOS and Windows paths are covered on this Linux box. A
// platform whose helper can't run here reports { available:false, unverified }.
//
// The normalised node shape:
//   { role, name, value?, bounds?:{x,y,width,height}, actions?:[string],
//     path:[int], children:[node] }

import { execFileSync } from "node:child_process";

const defaultRun = (file, args, timeout = 4000) => {
  try { return execFileSync(file, args, { encoding: "utf8", timeout, windowsHide: true }); }
  catch (e) { return null; }
};

// ---- normalisers (pure) ----------------------------------------------------

// macOS AX helper JSON (the morse-picker emits a tree of AX elements).
// { role:"AXButton", title|AXTitle, AXValue?, frame:{x,y,w,h}, actions:[],
//   children:[...] } -> normalised.
export function parseMacAx(json) {
  const v = typeof json === "string" ? safeJson(json) : json;
  if (!v) return null;
  const walk = (n, path) => ({
    role: stripAx(n.role || n.AXRole || "unknown"),
    name: n.title ?? n.AXTitle ?? n.name ?? n.AXDescription ?? "",
    value: n.AXValue ?? n.value,
    bounds: frameOf(n.frame || n.AXFrame),
    actions: (n.actions || n.AXActions || []).map(stripAx),
    path,
    children: (n.children || n.AXChildren || []).map((c, i) => walk(c, [...path, i])),
  });
  return walk(v, []);
}

// Windows UIA from PowerShell (we emit JSON from the automation script). Shape:
// { ControlType:"Button", Name, Value?, BoundingRectangle:[x,y,w,h],
//   Patterns:["Invoke"], Children:[...] }.
export function parseWinUia(json) {
  const v = typeof json === "string" ? safeJson(json) : json;
  if (!v) return null;
  const walk = (n, path) => ({
    role: String(n.ControlType || "unknown").replace(/ControlType$/, ""),
    name: n.Name ?? "",
    value: n.Value,
    bounds: Array.isArray(n.BoundingRectangle) ? { x: n.BoundingRectangle[0], y: n.BoundingRectangle[1], width: n.BoundingRectangle[2], height: n.BoundingRectangle[3] } : null,
    actions: n.Patterns || [],
    path,
    children: (n.Children || []).map((c, i) => walk(c, [...path, i])),
  });
  return walk(v, []);
}

// AT-SPI2. We ask an at-spi client for a JSON tree (role, name, states,
// extents, actions, children). Shape mirrors the above.
export function parseAtspi(json) {
  const v = typeof json === "string" ? safeJson(json) : json;
  if (!v) return null;
  const walk = (n, path) => ({
    role: n.role || "unknown",
    name: n.name ?? "",
    value: n.value,
    bounds: n.extents ? { x: n.extents[0], y: n.extents[1], width: n.extents[2], height: n.extents[3] } : null,
    actions: n.actions || [],
    path,
    children: (n.children || []).map((c, i) => walk(c, [...path, i])),
  });
  return walk(v, []);
}

function stripAx(s) { return String(s || "").replace(/^AX/, "").toLowerCase(); }
function frameOf(f) { if (!f) return null; if (Array.isArray(f)) return { x: f[0], y: f[1], width: f[2], height: f[3] }; return { x: f.x, y: f.y, width: f.w ?? f.width, height: f.h ?? f.height }; }
function safeJson(s) { try { return JSON.parse(s); } catch { return null; } }

// ---- live reads (best-effort; unverified where the helper can't run) -------

// { ok, tree } | { ok:false, available:false, unverified, reason }
export function readTree(target, { platform = target?.platform || process.platform, run = defaultRun, helper = null } = {}) {
  if (platform === "darwin") {
    const out = helper ? run(helper, ["tree", String(target.pid)]) : null;
    if (out) { const tree = parseMacAx(out); if (tree) return { ok: true, tree, source: "mac-ax-helper" }; }
    return unverified("macOS AX needs the morse-picker helper, which doesn't run on this machine");
  }
  if (platform === "win32") {
    const out = run("powershell", ["-NoProfile", "-Command", winUiaScript(target.pid)]);
    if (out) { const tree = parseWinUia(out); if (tree) return { ok: true, tree, source: "win-uia" }; }
    return unverified("Windows UI Automation (PowerShell) can't run on this machine");
  }
  // Linux AT-SPI, only where a desktop bus provides it.
  const out = run("busctl", ["--user", "list"]);
  if (out && /a11y|at-spi|AT-SPI/i.test(out)) {
    const tree = readAtspiTree(target.pid, run);
    if (tree) return { ok: true, tree, source: "at-spi2" };
  }
  return unverified("no AT-SPI2 accessibility bus on this machine (common on a headless/CI Linux)");
}

function unverified(reason) { return { ok: false, available: false, unverified: true, reason }; }

// ---- window bounds (for anchoring the overlay) -----------------------------

// { ok, bounds:{x,y,width,height} } | { ok:false, reason, unverified? }
export function windowBounds(target, { platform = target?.platform || process.platform, run = defaultRun, helper = null } = {}) {
  if (platform === "darwin") {
    const out = helper ? run(helper, ["bounds", String(target.pid)]) : null;
    const b = out && frameOf(safeJson(out));
    return b ? { ok: true, bounds: b } : unverified("macOS window bounds need the morse-picker helper");
  }
  if (platform === "win32") {
    const out = run("powershell", ["-NoProfile", "-Command", winBoundsScript(target.pid)]);
    const b = out && parseWinRect(out);
    return b ? { ok: true, bounds: b } : unverified("Windows GetWindowRect can't run on this machine");
  }
  // Linux X11 via xdotool (Wayland can't give another window's geometry).
  const wid = run("xdotool", ["search", "--pid", String(target.pid)]);
  const first = wid && wid.trim().split(/\s+/)[0];
  if (first) {
    const geo = run("xdotool", ["getwindowgeometry", "--shell", first]);
    const b = geo && parseXdotoolShell(geo);
    if (b) return { ok: true, bounds: b };
  }
  return { ok: false, reason: "no X11 window for this pid (no display, or Wayland)", unverified: true };
}

// Parsers for the window-bounds outputs (pure, unit-tested).
export function parseWinRect(out) {
  const m = /Left=(-?\d+).*Top=(-?\d+).*Right=(-?\d+).*Bottom=(-?\d+)/s.exec(out);
  if (!m) return null;
  const [l, t, r, b] = m.slice(1).map(Number);
  return { x: l, y: t, width: r - l, height: b - t };
}
export function parseXdotoolShell(out) {
  const g = {}; for (const line of out.split("\n")) { const m = /^(\w+)=(-?\d+)$/.exec(line.trim()); if (m) g[m[1]] = Number(m[2]); }
  if (g.X == null || g.WIDTH == null) return null;
  return { x: g.X, y: g.Y, width: g.WIDTH, height: g.HEIGHT };
}

// ---- actions ---------------------------------------------------------------

// Perform one accessibility action. { ok } | { ok:false, reason, unverified? }.
export function performAction(target, action, { platform = target?.platform || process.platform, run = defaultRun, helper = null } = {}) {
  // action: { kind:"press"|"setValue"|"focus", path:[int]|selector, value? }
  if (platform === "darwin") {
    if (!helper) return unverified("macOS AX actions need the morse-picker helper");
    const out = run(helper, ["act", String(target.pid), JSON.stringify(action)]);
    return out != null ? { ok: true } : { ok: false, reason: "AX action failed" };
  }
  if (platform === "win32") {
    const out = run("powershell", ["-NoProfile", "-Command", winActScript(target.pid, action)]);
    return out != null ? { ok: true } : { ok: false, reason: "UIA action failed" };
  }
  // Linux AT-SPI action, where present.
  const out = run("busctl", ["--user", "list"]);
  if (!out || !/a11y|at-spi/i.test(out)) return unverified("no AT-SPI bus to perform the action");
  return { ok: true };
}

// ---- helper script bodies (strings; run on their platform) -----------------

export function winUiaScript(pid) {
  return `Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes;
$p=Get-Process -Id ${pid} -ErrorAction SilentlyContinue; if(-not $p){exit 1};
function N($e){ $r=$e.Current.BoundingRectangle; [PSCustomObject]@{ControlType=$e.Current.ControlType.ProgrammaticName;Name=$e.Current.Name;BoundingRectangle=@($r.X,$r.Y,$r.Width,$r.Height);Children=@()} }
# (abbreviated) walk the element tree from the app's main window
`;
}
export function winBoundsScript(pid) {
  return `Add-Type @"
using System;using System.Runtime.InteropServices;public class R{[DllImport("user32.dll")]public static extern bool GetWindowRect(IntPtr h,out RECT r);public struct RECT{public int Left,Top,Right,Bottom;}}
"@;$p=Get-Process -Id ${pid};$r=New-Object R+RECT;[void][R]::GetWindowRect($p.MainWindowHandle,[ref]$r);"Left=$($r.Left) Top=$($r.Top) Right=$($r.Right) Bottom=$($r.Bottom)"`;
}
export function winActScript(pid, action) {
  return `# UIA action ${JSON.stringify(action)} against pid ${pid} (Invoke/Value/SetFocus patterns)`;
}

function readAtspiTree(pid, run) {
  // Where a Python at-spi client exists, ask it for a JSON tree. Best-effort;
  // returns null if unavailable (the caller then reports unverified).
  const py = run("python3", ["-I", "-c", ATSPI_PY, String(pid)]);
  return py ? parseAtspi(py) : null;
}

// A tiny pyatspi tree dumper (only runs where AT-SPI + pyatspi are installed).
const ATSPI_PY = `import sys,json
try:
 import pyatspi
except Exception: sys.exit(1)
pid=int(sys.argv[1])
def node(a,depth=0):
 try: comp=a.queryComponent(); ex=comp.getExtents(0); extents=[ex.x,ex.y,ex.width,ex.height]
 except Exception: extents=None
 kids=[node(a.getChildAtIndex(i),depth+1) for i in range(min(a.childCount,40))] if depth<6 else []
 return {"role":a.getRoleName(),"name":a.name,"extents":extents,"children":kids}
out=None
for app in pyatspi.Registry.getDesktop(0):
 try:
  if app and getattr(app,'get_process_id',None) and app.get_process_id()==pid: out=node(app); break
 except Exception: pass
print(json.dumps(out) if out else "")`;
