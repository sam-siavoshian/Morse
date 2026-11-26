// Window → PID → executable → owner → window, and grouping an app's processes.
// All through the injectable host, so the per-platform logic runs against
// fixtures on Linux CI. Read-only: process tables, /proc, and best-effort
// shell-outs for the frontmost window and geometry.
//
// Salvaged from v1 native-dbi/discover.js and native-dbi/window-bounds.js,
// generalised for the v2 TargetContext.

import crypto from "node:crypto";

export function frontmostPid(host) {
  return host.process.activeWindowPid();
}

// Why frontmost/window info may be unavailable, for a diagnostic.
export function frontmostHint(host) {
  if (host.platform === "linux" && host.env.WAYLAND_DISPLAY && !host.env.DISPLAY) {
    return "On Wayland, another window's PID and geometry aren't exposed to other apps. Target by name or PID instead.";
  }
  if (host.platform === "linux") return "Install xdotool (and run under X11), or target by name/PID.";
  return "Couldn't read the frontmost window. Target by name or PID.";
}

export function rowFor(host, pid) {
  return host.process.listProcesses().find(p => p.pid === pid) || null;
}

export function exeFor(host, pid, row) {
  return host.process.exePath(pid, row) || "";
}

export function ownerFor(host, pid) {
  const user = host.process.processOwner(pid);
  const me = host.currentUser();
  return { uid: user, isCurrentUser: user == null ? null : me != null ? user === me : null };
}

export function windowFor(host, pid) {
  try { return host.process.windowInfo(pid) || null; } catch { return null; }
}

// Every process belonging to the same app as `pid`/`exe`: the main process and
// its renderers/helpers. Grouped by the resolved executable and, for a macOS
// bundle, by the bundle path prefix. Returns sorted unique pids, main first.
export function groupPids(host, { pid, exe, bundle, procs = host.process.listProcesses() }) {
  const pp = host.pp;
  const base = s => String(s || "").split(/[\\/]/).pop();
  const argv0 = cmd => {
    const s = String(cmd || "").trim();
    if (s[0] === '"') return s.slice(1, s.indexOf('"', 1));
    return s.split(/\s+/)[0];
  };
  const exeBase = base(exe);
  const matches = p => {
    const a0 = p.exe || argv0(p.cmd);
    if (bundle && String(p.cmd || "").includes(bundle)) return true;
    if (exe && (a0 === exe || p.exe === exe)) return true;
    // Helpers sit next to the main binary (…/<App> Helper (Renderer)).
    if (bundle && a0.startsWith(bundle)) return true;
    if (exe && pp.dirname(a0) === pp.dirname(exe) && base(a0).toLowerCase().includes(exeBase.toLowerCase().split(" ")[0])) return true;
    return false;
  };
  const pids = new Set([pid]);
  for (const p of procs) if (p.pid !== pid && matches(p)) pids.add(p.pid);
  const main = mainPid(procs, pids, pid);
  return [main, ...[...pids].filter(x => x !== main).sort((a, b) => a - b)];
}

// The app's main process is the one whose parent is outside the group
// (renderers are children of the main process).
function mainPid(procs, pids, fallback) {
  const byPid = new Map(procs.map(p => [p.pid, p]));
  for (const id of pids) {
    const ppid = byPid.get(id)?.ppid;
    if (ppid == null || !pids.has(ppid)) return id;
  }
  return fallback;
}

// A stable per-app id: the bundle id when known, else a short hash of the
// resolved executable/bundle path. Survives restarts and version bumps.
export function stableId({ bundleId, bundle, exe }) {
  if (bundleId) return bundleId;
  const key = bundle || exe || "";
  return key ? "exe:" + crypto.createHash("sha256").update(key).digest("hex").slice(0, 16) : "unknown";
}
