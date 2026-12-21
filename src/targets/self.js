// Morse as an app Morse can change: the TargetContext for Morse itself, and
// how to tell one of Morse's own processes from any other app's.
//
//   SELF_ID                 the target id every change to Morse is saved under
//   isSelfTarget(t)         is this TargetContext Morse itself?
//   isMorseItself(exe)      is this executable Morse's own (packaged builds)?
//   isMorseProcess({pid, exe})  this service, the native host, or an exe inside Morse
//   selfTarget({ version }) the TargetContext for Morse, always the same id
//   selfCapabilities()      what can change Morse, and why the rest can't
//
// Morse is listed first among the apps, open or not (it always runs), and is
// changed through its own write path, the self adapter (src/adapters/self):
// its pages' look, pages of its own in the Morse window, buttons in its bar
// and items in its menu, on top of Backend features, hotkeys and overlays like
// any app. Its processes stay as shipped: they hold the person's keys and the
// Backend's token, and they show and answer every request for an OK, so a
// change to them could take the person's say away (docs/dev/security.md,
// "Morse changing itself").

import path from "node:path";
import { realpathSync } from "node:fs";

export const SELF_ID = "morse";
export const SELF_KIND = "morse";

export const isSelfTarget = (t) => !!t && typeof t === "object" && t.id === SELF_ID && t.kind === SELF_KIND;

// In the built app every Morse process runs Morse's own executable or one
// inside its install. In the Electron build that's the app itself. With the
// native host it's the host (MORSE_HOST_EXE, the host's own path) and the
// Node.js Morse downloaded (this process's own executable), which runs the
// window, the service and the Morse Backend in process mode. MORSE_HOST_PID
// is set only when the host started this service; in development (plain
// node) no executable counts as Morse's.
const fromApp = () => !!process.versions.electron || !!process.env.MORSE_HOST_PID;
const hostExe = () => process.env.MORSE_HOST_EXE || process.env.MORSE_NODE_LAUNCHER || "";

export function isMorseItself(exe, execPath = process.execPath, packaged = fromApp(), host = hostExe()) {
  if (!packaged || !exe) return false;
  const norm = (p) => { try { return realpathSync(p); } catch { return path.resolve(p); } };
  const it = norm(exe);
  for (const p of [execPath, host].filter(Boolean)) {
    const own = norm(p);
    if (it === own) return true;
    // A Mac app is its whole bundle (helpers live inside it); elsewhere, the folder it's in.
    const app = path.dirname(path.dirname(path.dirname(own)));
    const home = /\.app$/i.test(app) ? app : path.dirname(own);
    if (it.startsWith(home + path.sep)) return true;
  }
  return false;
}

/** The process that draws Morse's windows, or null when there is none (the command line). */
export const hostPid = () => {
  const n = Number(process.env.MORSE_HOST_PID);
  return Number.isInteger(n) && n > 0 ? n : null;
};

/** This service, the native host that started it, or any process running Morse's own executables. */
export function isMorseProcess({ pid = null, exe = null } = {}) {
  const n = pid != null ? Number(pid) : null;
  if (n != null && (n === process.pid || n === hostPid())) return true;
  return isMorseItself(exe);
}

// The .app a Mac executable sits in (Morse.app/Contents/MacOS/morse), or null.
function bundleOf(exe) {
  if (process.platform !== "darwin" || !exe) return null;
  const app = path.dirname(path.dirname(path.dirname(exe)));
  return /\.app$/i.test(app) ? app : null;
}

/**
 * Morse's own TargetContext. Its pid is the process that draws Morse's
 * windows (the native host, when it started this service; this service
 * otherwise), so a person picking Morse, or pressing the shortcut over the
 * Morse window, lands here.
 */
export function selfTarget({ version = null, window = null } = {}) {
  const host = hostPid();
  const exe = hostExe() || process.execPath;
  return {
    id: SELF_ID,
    name: "Morse",
    pid: host ?? process.pid,
    pids: [...new Set([host, process.pid].filter(Boolean))],
    exe,
    bundle: bundleOf(exe),
    version: version ? String(version) : null,
    platform: process.platform,
    arch: process.arch,
    format: process.platform === "darwin" ? "macho" : process.platform === "win32" ? "pe" : "elf",
    kind: SELF_KIND,
    runtimes: [{ type: "node", version: process.versions.node }],
    signing: null,
    owner: { uid: typeof process.getuid === "function" ? process.getuid() : null, isCurrentUser: true },
    window,
    capabilities: selfCapabilities(),
  };
}

export const SELF_REASONS = Object.freeze({
  self: "Morse's own pages, its bar, its menu and pages of your own in the Morse window",
  web: "Morse's own pages change through self parts",
  native: "Morse's own processes keep your keys and your OKs, so they stay as shipped",
});

export function selfCapabilities(platform = process.platform) {
  // src/adapters/ui/ax.js ownWindows: nothing reads, presses or captures Morse's own windows.
  const ax = platform === "darwin" ? "macOS Accessibility" : platform === "win32" ? "UI Automation" : "AT-SPI";
  return {
    self: { ok: true, reason: SELF_REASONS.self },
    web: { ok: false, reason: SELF_REASONS.web },
    native: { ok: false, reason: SELF_REASONS.native },
    ui: { ok: true, reason: `overlays over Morse's windows; ${ax} never reads or presses them, as they ask for your OK` },
    os: { ok: true, reason: "hotkeys, the clipboard, files and commands, each after your OK" },
  };
}
