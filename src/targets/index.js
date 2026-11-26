// src/targets — discovery + classification, producing the TargetContext the
// rest of Morse is built against (ARCHITECTURE.md §TargetContext).
//
//   frontmost()      the app under the frontmost window → a TargetContext
//   fromPid(pid)     a running process → a TargetContext
//   find(nameOrPath) a path to an app/exe, or a name matched against list()
//   list()           every app Morse can see running now
//   classify(exe)    the static shape of one executable (no running process)
//
// All pure header/plist/asar parsing and every process query goes through an
// injectable host (createHost), so each platform's logic runs against fixture
// trees on Linux CI. Pass { host } to any export to use a fixture host.

import { createHost } from "./host.js";
import { classify as classifyExe } from "./classify.js";
import { bundleOf } from "./bundle.js";
import { computeCapabilities } from "./capabilities.js";
import {
  frontmostPid, frontmostHint, rowFor, exeFor, ownerFor, windowFor,
  groupPids, stableId,
} from "./discover.js";

export { createHost } from "./host.js";
export { frontmostHint } from "./discover.js";

// The static shape of one executable. No running process is required.
export function classify(exe, { host = createHost() } = {}) {
  return classifyExe(exe, { host });
}

// Assemble a full TargetContext from a classification plus live process facts.
function assemble(host, { cls, pid, pids, owner, window }) {
  const id = stableId({ bundleId: cls.bundleId, bundle: cls.bundle, exe: cls.exe });
  const capabilities = computeCapabilities({
    kind: cls.kind, format: cls.format, signing: cls.signing, owner, platform: host.platform,
  });
  return {
    id,
    name: cls.name,
    pid: pid ?? null,
    pids: pids ?? (pid ? [pid] : []),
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
    capabilities,
  };
}

// A running PID → TargetContext (or { error } when the PID can't be resolved).
export function fromPid(pid, { host = createHost() } = {}) {
  if (!Number.isInteger(pid) || pid <= 0) return { error: "a positive integer pid is required" };
  const row = rowFor(host, pid);
  const exe = exeFor(host, pid, row);
  if (!exe) return { error: `couldn't resolve the executable for pid ${pid}` };
  const bundle = host.platform === "darwin" ? bundleOf(exe) : null;
  const cls = classifyExe(bundle || exe, { host });
  const owner = ownerFor(host, pid);
  const pids = groupPids(host, { pid, exe: cls.exe, bundle: cls.bundle });
  const window = windowFor(host, pids[0] === pid ? pid : pids[0]) || windowFor(host, pid);
  return assemble(host, { cls, pid: pids[0], pids, owner, window });
}

// The app under the frontmost window → TargetContext (or { error, hint }).
export function frontmost({ host = createHost() } = {}) {
  const pid = frontmostPid(host);
  if (!pid) return { error: "no frontmost window", hint: frontmostHint(host) };
  return fromPid(pid, { host });
}

// A path to an app/exe, or a name. A path classifies directly (no running
// process); a name is matched against the running apps from list().
export function find(nameOrPath, { host = createHost() } = {}) {
  const q = String(nameOrPath || "").trim();
  if (!q) return { error: "give an app name or a path" };
  const looksLikePath = /[\\/]/.test(q) || /\.(app|exe)$/i.test(q);
  if (looksLikePath && (host.exists(q) || host.exists(bundleOf(q) || ""))) {
    const cls = classifyExe(q, { host });
    // Attach a running pid if one of its processes is up.
    const running = list({ host }).find(t => t.exe === cls.exe || (cls.bundle && t.bundle === cls.bundle));
    if (running) return running;
    return assemble(host, { cls, pid: null, pids: [], owner: null, window: null });
  }
  const apps = list({ host });
  const norm = s => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  const nq = norm(q);
  const scored = apps.map(a => {
    const nn = norm(a.name);
    let s = 0;
    if (nn === nq) s = 100;
    else if (nq.length >= 2 && nn.startsWith(nq)) s = 90;
    else if (nq.length >= 3 && nn.includes(nq)) s = 70;
    return { a, s };
  }).filter(x => x.s > 0).sort((x, y) => y.s - x.s);
  if (!scored.length) return { error: `no running app matches "${q}"`, hint: "run list() to see running targets, or pass a path" };
  const top = scored.filter(x => x.s === scored[0].s);
  if (top.length > 1 && scored[0].s < 100) return { error: `"${q}" is ambiguous`, candidates: top.map(x => x.a.name) };
  return top[0].a;
}

// Every app Morse can see running. One context per distinct executable; the
// main process of each group is used. Helpers and obvious non-apps are skipped.
export function list({ host = createHost() } = {}) {
  const procs = host.process.listProcesses();
  const me = typeof process !== "undefined" ? process.pid : null;
  const seen = new Set();
  const out = [];
  for (const p of procs) {
    if (p.pid === me) continue;
    if (/\s"?--type=/.test(p.cmd)) continue; // renderer/helper child processes
    const exe = exeFor(host, p.pid, p);
    if (!exe || isSystemPath(exe, host.platform)) continue;
    const bundle = host.platform === "darwin" ? bundleOf(exe) : null;
    const key = bundle || exe;
    if (seen.has(key)) continue;
    seen.add(key);
    let cls;
    try { cls = classifyExe(bundle || exe, { host }); } catch { continue; }
    if (!cls.format && cls.kind === "unknown") continue; // not a classifiable app
    const owner = ownerFor(host, p.pid);
    const pids = groupPids(host, { pid: p.pid, exe: cls.exe, bundle: cls.bundle, procs });
    const window = windowFor(host, pids[0]);
    out.push(assemble(host, { cls, pid: pids[0], pids, owner, window }));
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

function isSystemPath(exe, platform) {
  if (platform === "linux") return /^\/(usr\/lib|lib|lib64|usr\/libexec|sbin|usr\/sbin)\//.test(exe) || /\/(systemd|dbus-daemon|Xorg|gnome-shell|pipewire|pulseaudio)(-\w+)?$/.test(exe);
  if (platform === "darwin") return /^\/(System|usr\/libexec|usr\/sbin|sbin)\//.test(exe);
  if (platform === "win32") return /\\Windows\\(System32|SysWOW64)\\/i.test(exe);
  return false;
}
