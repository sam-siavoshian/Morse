// src/targets — discovery and classification, producing the TargetContext the
// rest of Morse is built against (ARCHITECTURE.md §TargetContext).
//
//   frontmost()       the app with the focused window → TargetContext
//   fromPid(pid)      a running process → TargetContext
//   find(nameOrPath)  a path to an app/exe, or a name matched against list()
//   list()            the apps running now, one context per app
//   classify(exe)     the static shape of one executable
//
// frontmost/fromPid/find answer a miss with { error, hint? } instead of
// throwing. Every function is synchronous and takes an optional { host }
// (createHost) so each platform's logic runs against fixtures on Linux CI.

import { createHost } from "./host.js";
import { classify as classifyExe } from "./classify.js";
import { bundleOf } from "./bundle.js";
import { computeCapabilities } from "./capabilities.js";
import { ownerOf, exeOf, groupPids, appPids, isHelperProcess, isSystemProcess, stableId } from "./discover.js";

export { createHost } from "./host.js";

// One real host for the process lifetime, so the classification cache below
// survives between calls (the service's watcher calls list() on a timer).
let realHost = null;
const defaultHost = () => (realHost ??= createHost());

// Classification is the expensive part (file reads, codesign). Cache it per
// host, keyed by path and invalidated when the binary's size or mtime changes.
const caches = new WeakMap();
function classifyCached(host, path) {
  let cache = caches.get(host);
  if (!cache) caches.set(host, (cache = new Map()));
  const st = host.stat?.(path);
  const sig = st ? `${st.size}:${st.mtimeMs}` : null;
  const hit = cache.get(path);
  if (hit && sig && hit.sig === sig) return hit.cls;
  const cls = classifyExe(path, { host });
  if (sig) {
    if (cache.size > 500) cache.delete(cache.keys().next().value);
    cache.set(path, { sig, cls });
  }
  return cls;
}

export function classify(exe, { host = defaultHost() } = {}) {
  return classifyExe(exe, { host });
}

function assemble(host, { cls, pid = null, pids = [], owner = null, window = null }) {
  return {
    id: stableId({ bundleId: cls.bundleId, bundle: cls.bundle, exe: cls.exe }),
    name: cls.name,
    pid,
    pids,
    exe: cls.exe,
    bundle: cls.bundle,
    version: cls.version,
    platform: host.platform,
    arch: cls.arch,
    format: cls.format,
    kind: cls.kind,
    runtimes: cls.runtimes,
    signing: cls.signing,
    owner,
    window,
    capabilities: computeCapabilities({ kind: cls.kind, format: cls.format, signing: cls.signing, owner, platform: host.platform }),
  };
}

// The context for one running process, given the process table. `window`,
// when known (the focused window from frontmost), wins over a lookup.
function contextFor(host, pid, procs, window) {
  const row = procs.find(p => p.pid === pid) || null;
  const exe = exeOf(host, pid, row);
  if (!exe) {
    return row
      ? { error: `couldn't read the executable of pid ${pid}`, hint: "It may belong to another user, or be a kernel thread." }
      : { error: `no running process with pid ${pid}` };
  }
  const bundle = host.platform === "darwin" ? bundleOf(exe) : null;
  const cls = classifyCached(host, bundle || exe);
  const pids = groupPids(host, { pid, exe: cls.exe, bundle: cls.bundle, procs });
  const main = pids[0];
  const owner = ownerOf(host, main, procs.find(p => p.pid === main) || row);
  return assemble(host, { cls, pid: main, pids, owner, window: window ?? windowOf(host, main, pid) });
}

function windowOf(host, ...pids) {
  for (const pid of new Set(pids)) {
    try { const w = host.process.windowInfo(pid); if (w) return w; } catch {}
  }
  return null;
}

export function fromPid(pid, { host = defaultHost() } = {}) {
  if (!Number.isInteger(pid) || pid <= 0) return { error: "a positive integer pid is required" };
  return contextFor(host, pid, host.process.listProcesses({ owners: true }), null);
}

export function frontmost({ host = defaultHost() } = {}) {
  const active = host.process.activeWindow();
  if (!active?.pid) return { error: "couldn't tell which window is in front", hint: frontmostHint(host) };
  return contextFor(host, active.pid, host.process.listProcesses({ owners: true }), active.window);
}

export function frontmostHint(host = defaultHost()) {
  if (host.platform === "linux" && !host.env.DISPLAY) {
    return host.env.WAYLAND_DISPLAY
      ? "Wayland doesn't let one app see another's window. Pick the app by name or PID instead."
      : "No X display. Pick the app by name or PID instead.";
  }
  if (host.platform === "linux") return "Install xdotool to follow the focused window, or pick the app by name or PID.";
  if (host.platform === "darwin") return "Allow Morse to control System Events (System Settings → Privacy & Security → Automation), or pick the app by name or PID.";
  return "Couldn't read the focused window. Pick the app by name or PID.";
}

// A path classifies directly (attaching the running process when there is
// one); anything else is a name matched against list().
export function find(nameOrPath, { host = defaultHost() } = {}) {
  const q = String(nameOrPath || "").trim();
  if (!q) return { error: "give an app name or a path" };
  if (host.pp.isAbsolute(q)) {
    if (!host.exists(q)) return { error: `nothing at ${q}` };
    const cls = classifyCached(host, (host.platform === "darwin" && bundleOf(q)) || q);
    if (!cls.format && cls.kind === "unknown") return { error: `${q} isn't an app or executable Morse recognises` };
    return list({ host }).find(a => a.exe === cls.exe || (cls.bundle && a.bundle === cls.bundle)) || assemble(host, { cls });
  }
  const norm = s => String(s || "").toLowerCase().replace(/\.(app|exe)$/, "").replace(/[^a-z0-9]/g, "");
  const nq = norm(q);
  if (!nq) return { error: `"${q}" isn't an app name` };
  const score = a => {
    const names = [a.name, host.pp.basename(a.exe || "")].map(norm);
    if (names.includes(nq) || (a.bundle && norm(host.pp.basename(a.bundle)) === nq)) return 3;
    if (names.some(n => n.startsWith(nq))) return 2;
    if (nq.length >= 3 && names.some(n => n.includes(nq))) return 1;
    return 0;
  };
  const scored = list({ host }).map(a => ({ a, s: score(a) })).filter(x => x.s > 0);
  if (!scored.length) return { error: `no running app matches "${q}"`, hint: "See the running apps with `morse apps`, or give a path." };
  const best = Math.max(...scored.map(x => x.s));
  const top = scored.filter(x => x.s === best);
  if (top.length > 1) return { error: `"${q}" matches ${top.length} running apps`, hint: `Be more specific: ${top.map(x => x.a.name).join(", ")}`, candidates: top.map(x => x.a.name) };
  return top[0].a;
}

// Every app running now, one context per app (per executable, or per .app
// bundle on macOS), sorted by name. `pids` holds every process of the app,
// across instances; `pid` is the main process of the oldest instance (use
// fromPid for one particular instance). Chromium helpers, OS services and
// Morse's own process are not listed as apps of their own.
export function list({ host = defaultHost() } = {}) {
  return listApps(host, host.process.listProcesses({ owners: true }).filter(p => p.pid !== process.pid), null);
}

// The apps a person can switch Morse to: list() narrowed to apps with a window
// on screen. Only those apps are classified (a cold list() reads every running
// program, seconds on a busy machine). When the system can't say which have a
// window, every app.
export function windowed({ host = defaultHost() } = {}) {
  const procs = host.process.listProcesses({ owners: true }).filter(p => p.pid !== process.pid);
  const visible = host.process.visiblePids?.() || null;
  if (!visible) return listApps(host, procs, null);
  const keys = new Set();
  for (const p of procs) {
    if (!visible.has(p.pid)) continue;
    const exe = exeOf(host, p.pid, p);
    if (exe) keys.add(appKey(host, exe));
  }
  const apps = listApps(host, procs, keys);
  // A window can belong to a child process (Firefox's content process): the app holds it.
  return apps.filter((a) => (a.pids?.length ? a.pids : [a.pid]).some((pid) => visible.has(pid)));
}

// One app per executable, or per .app bundle on macOS.
const appKey = (host, exe) => (host.platform === "darwin" && bundleOf(exe)) || exe;

// wanted: the app keys to list (null: all).
function listApps(host, procs, wanted) {
  const seen = new Set();
  const out = [];
  for (const p of procs) {
    if (isHelperProcess(p)) continue;
    const exe = exeOf(host, p.pid, p);
    if (!exe || isSystemProcess(exe, host.platform, p)) continue;
    const key = appKey(host, exe);
    if (wanted && !wanted.has(key)) continue;
    if (seen.has(key)) continue;
    seen.add(key);
    let cls;
    try { cls = classifyCached(host, key); } catch { continue; }
    if (!cls.format && cls.kind === "unknown") continue; // nothing Morse recognises
    const pids = appPids(host, { exe: cls.exe, bundle: cls.bundle, procs });
    if (!pids.includes(p.pid)) pids.push(p.pid); // exe seen via argv[0] only
    const main = pids[0];
    const owner = ownerOf(host, main, procs.find(r => r.pid === main) || p);
    out.push(assemble(host, { cls, pid: main, pids, owner, window: windowOf(host, main) }));
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}
