// Process-level facts for a TargetContext: owner, the app's process group,
// which processes count as apps, and the stable per-app id. Pure functions
// over the host's process rows, so they run against fixtures on Linux CI.

import crypto from "node:crypto";

// { uid, isCurrentUser } for a process. isCurrentUser is null when the owner
// couldn't be read; it is never guessed.
export function ownerOf(host, pid, row) {
  const uid = row?.uid ?? host.process.processOwner(pid) ?? null;
  const me = host.currentUser().uid;
  if (uid == null || me == null) return { uid, isCurrentUser: null };
  const same = host.platform === "win32" ? String(uid).toLowerCase() === String(me).toLowerCase() : uid === me;
  return { uid, isCurrentUser: same };
}

// The first word of a command line (quoted on Windows when it has spaces).
export function argv0(cmd) {
  const s = String(cmd || "").trim();
  if (s[0] === '"') { const end = s.indexOf('"', 1); return end > 0 ? s.slice(1, end) : s.slice(1); }
  return s.split(/\s+/)[0] || "";
}

// The executable of a process row: what the OS reported, else an absolute
// argv[0]. A relative argv[0] ("bash") names no file, so it isn't used.
export function exeOf(host, pid, row) {
  const exe = host.process.exePath(pid, row);
  if (exe) return exe;
  const a0 = argv0(row?.cmd);
  return host.pp.isAbsolute(a0) ? a0 : "";
}

// The process tree of one running instance of an app: its main process (the
// requested pid's furthest ancestor that is still the same app) and every
// descendant that is the same app — same executable, or on macOS an
// executable inside the same .app bundle, where Chromium/Electron helpers
// live. A second, independent instance (another profile) is not included.
// Returns the main pid first, then the rest sorted.
function sameAppAs({ exe, bundle }) {
  const inBundle = bundle ? `${bundle}/` : null;
  return p => {
    const e = p.exe || argv0(p.cmd);
    return (!!exe && e === exe) || (!!inBundle && e.startsWith(inBundle));
  };
}

// Every process of an app across all its running instances, for list(): the
// main process of the oldest instance (lowest root pid) first.
export function appPids(host, { exe, bundle, procs }) {
  const members = procs.filter(sameAppAs({ exe, bundle }));
  const ids = new Set(members.map(p => p.pid));
  const roots = members.filter(p => !ids.has(p.ppid)).map(p => p.pid).sort((a, b) => a - b);
  const main = roots[0] ?? members[0]?.pid;
  return main == null ? [] : [main, ...[...ids].filter(x => x !== main).sort((a, b) => a - b)];
}

export function groupPids(host, { pid, exe, bundle, procs }) {
  const same = sameAppAs({ exe, bundle });
  const members = new Map(procs.filter(p => p.pid === pid || same(p)).map(p => [p.pid, p]));
  if (!members.has(pid)) members.set(pid, { pid, ppid: null });
  let main = pid;
  for (const seen = new Set(); !seen.has(main); ) {
    seen.add(main);
    const parent = members.get(main).ppid;
    if (parent != null && members.has(parent)) main = parent;
  }
  const children = new Map();
  for (const p of members.values()) if (p.ppid != null) (children.get(p.ppid) || children.set(p.ppid, []).get(p.ppid)).push(p.pid);
  const tree = new Set([main]);
  for (const stack = [main]; stack.length; ) {
    for (const c of children.get(stack.pop()) || []) if (!tree.has(c)) { tree.add(c); stack.push(c); }
  }
  return [main, ...[...tree].filter(x => x !== main).sort((a, b) => a - b)];
}

// Chromium/Electron child processes carry --type=renderer|gpu-process|utility…
export function isHelperProcess(row) {
  return /(^|\s)"?--type=/.test(String(row?.cmd || ""));
}

// Is an executable a candidate *app* rather than OS plumbing? Deliberately
// narrow: it only drops daemons and system services, never an app because of
// where it is installed (Firefox and Slack live in /usr/lib on Linux; Notes
// and Finder live under /System on macOS and are still UI targets).
export function isSystemProcess(exe, platform, row = null) {
  if (platform === "linux") {
    return /^\/(usr\/)?(sbin|libexec|lib\/systemd)\//.test(exe) || /^\/usr\/lib\/(systemd|polkit-1|udisks2|upower|bluetooth|NetworkManager|xorg)\//.test(exe)
      || /\/(dbus-daemon|dbus-broker\S*|Xorg|Xwayland|pipewire\S*|wireplumber|pulseaudio|gvfsd\S*|at-spi\S*)$/.test(exe);
  }
  if (platform === "darwin") {
    if (/^\/(usr\/libexec|usr\/sbin|sbin)\//.test(exe)) return true;
    // Under /System only real apps count: /System/Applications/*.app and the
    // Finder. Frameworks, daemons and agents are plumbing.
    if (/^\/System\//.test(exe)) return !/^\/System\/(Applications\/|Library\/CoreServices\/Finder\.app\/)/.test(exe);
    return false;
  }
  if (platform === "win32") {
    // Session 0 is services. In the Windows folder only programs with a window
    // count: Notepad, Paint and the like live in System32 next to svchost,
    // conhost and dllhost, and only the window tells them apart.
    if (row?.session === 0) return true;
    if (/\\Windows\\(System32|SysWOW64|WinSxS)\\/i.test(exe)) return row?.windowed !== true;
    return false;
  }
  return false;
}

// A stable per-app id: the bundle id when known, else a short hash of the
// bundle or executable path. Survives restarts and version bumps.
export function stableId({ bundleId, bundle, exe }) {
  if (bundleId) return bundleId;
  const key = bundle || exe || "";
  return key ? "exe:" + crypto.createHash("sha256").update(key).digest("hex").slice(0, 16) : "unknown";
}
