// Reaching a renderer of an ALREADY-RUNNING Chromium-family app, without the
// person having opened it through Morse. The transport is internal to the web
// adapter; this module finds (or, as a last resort, offers) a way in.
//
// Preference order, honest about what actually works per platform:
//
//   1. A debugging endpoint the app ALREADY exposes:
//        - a --remote-debugging-port=N already on the running app's command
//          line (it was launched with one);
//        - a DevToolsActivePort file in the app's user-data dir (Chromium
//          writes "<port>\n<wsPath>" there whenever remote debugging is on);
//        - (Windows) a WebView2 app started with
//          --remote-debugging-port via WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS.
//      This is the reliable path and needs no restart.
//
//   2. Enabling the inspector in a running Electron MAIN process without a
//      restart. Investigated and implemented best-effort, NOT the default — see
//      tryEnableNodeInspector() for exactly what is and isn't reliable.
//
//   3. Last resort: a one-time relaunch with a private local debugging channel.
//      Surfaced as { needsRelaunch } so the UI can ask the person; never run
//      automatically here.
//
// Loopback only throughout. Nothing here disables a protection or re-signs a
// binary; reading fuses/cmdline is read-only.

import { readFileSync, existsSync, readdirSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { httpVersion } from "./transport.js";

// ---- reading the running app --------------------------------------------

// The running app's argv, per platform (read-only). Linux: /proc/<pid>/cmdline.
export function processArgs(pid, { platform = process.platform, read = p => readFileSync(p) } = {}) {
  try {
    if (platform === "linux") {
      const raw = read(`/proc/${pid}/cmdline`);
      return raw.toString("utf8").split("\0").filter(Boolean);
    }
    // macOS/Windows have no /proc; the targets producer passes argv when it has
    // it (ps -o command / Win32_Process.CommandLine). Fall back to none.
    return [];
  } catch { return []; }
}

// A --remote-debugging-port already on the command line → its port, or null.
export function portFromArgs(args = []) {
  for (const a of args) {
    const m = /^--?remote-debugging-port=(\d+)$/.exec(a);
    if (m) { const p = Number(m[1]); if (p > 0 && p < 65536) return p; }
  }
  // "--remote-debugging-port 9222" split form
  const i = args.findIndex(a => /^--?remote-debugging-port$/.test(a));
  if (i >= 0 && /^\d+$/.test(args[i + 1] || "")) return Number(args[i + 1]);
  return null;
}

// Chromium writes DevToolsActivePort into the user-data dir while remote
// debugging is on: first line the port, second line the browser ws path.
export function readDevToolsActivePort(userDataDir, { read = p => readFileSync(p, "utf8") } = {}) {
  try {
    const txt = read(path.join(userDataDir, "DevToolsActivePort")).trim().split("\n");
    const port = Number(txt[0]);
    if (port > 0 && port < 65536) return { port, wsPath: txt[1] || null };
  } catch {}
  return null;
}

// The --user-data-dir on the command line, if any.
export function userDataDirFromArgs(args = []) {
  for (const a of args) { const m = /^--?user-data-dir=(.+)$/.exec(a); if (m) return m[1]; }
  const i = args.findIndex(a => /^--?user-data-dir$/.test(a));
  return i >= 0 ? args[i + 1] || null : null;
}

// ---- the reliable path: an endpoint the app already exposes --------------

// { ok, port, reason } | { ok:false, needsRelaunch, relaunch, reason }.
// `target` is a TargetContext; opts let tests inject argv / fs / a prober.
export async function discoverEndpoint(target, opts = {}) {
  const platform = opts.platform || target?.platform || process.platform;
  const args = opts.args || processArgs(target?.pid, { platform, ...(opts.read ? { read: opts.read } : {}) });
  const answers = opts.answers || (port => portAnswers(port));

  // 1a. A port already on the command line.
  const cmdPort = portFromArgs(args);
  if (cmdPort && await answers(cmdPort)) return { ok: true, port: cmdPort, how: "existing --remote-debugging-port on the running app", restart: false };

  // 1b. DevToolsActivePort in the app's user-data dir (cmdline or known defaults).
  const dirs = [];
  const fromArgs = userDataDirFromArgs(args);
  if (fromArgs) dirs.push(fromArgs);
  if (target?.name) dirs.push(...defaultUserDataDirs(target.name, platform));
  for (const dir of dirs) {
    const found = readDevToolsActivePort(dir, opts.read ? { read: opts.read } : {});
    if (found && await answers(found.port)) return { ok: true, port: found.port, how: `DevToolsActivePort in ${dir}`, restart: false };
  }

  // 2. Electron main-process inspector (best-effort, documented limits).
  if (opts.tryInspector && isElectron(target)) {
    const r = await tryEnableNodeInspector(target, { answers, ...opts });
    if (r.ok) return { ok: true, port: r.port, how: "enabled the running Electron Node inspector (SIGUSR1)", restart: false, caveat: r.caveat };
  }

  // 3. Last resort: offer a one-time relaunch with a private debugging channel.
  const relaunch = buildRelaunch(target, args, platform);
  return {
    ok: false,
    needsRelaunch: true,
    relaunch,
    reason: "This app isn't exposing a local debugging endpoint, and Morse won't change its files to add one. Morse can reopen it once with a private local debugging channel — your choice.",
  };
}

// Known default user-data dirs per app name, where DevToolsActivePort may sit.
export function defaultUserDataDirs(appName, platform = process.platform) {
  const home = os.homedir();
  const slugs = [appName, appName.replace(/\s+/g, "")];
  const out = [];
  for (const s of slugs) {
    if (platform === "darwin") out.push(path.join(home, "Library", "Application Support", s));
    else if (platform === "win32") out.push(path.join(process.env.APPDATA || path.join(home, "AppData", "Roaming"), s));
    else { out.push(path.join(process.env.XDG_CONFIG_HOME || path.join(home, ".config"), s)); out.push(path.join(home, `.${s.toLowerCase()}`)); }
  }
  return out;
}

function isElectron(target) {
  return target?.kind === "electron" || (target?.runtimes || []).some(r => r.type === "electron");
}

// ---- Electron main-process inspector: what's real, what isn't -------------
//
// You CAN open the Node inspector in a running Electron main process without a
// restart: on macOS/Linux, SIGUSR1 makes the V8 inspector listen on 127.0.0.1:
// 9229. BUT:
//   - it only works if the EnableNodeCliInspectArguments fuse is on (most
//     production Electron apps fuse it OFF), and `process._debugProcess(pid)`
//     (Windows' equivalent) likewise needs it;
//   - what you get is the MAIN process's Node inspector, not a renderer's CDP.
//     To change what the person sees you then have to evaluate code in the main
//     process that drives `webContents` (e.g. webContents.executeJavaScript /
//     insertCSS, or opens a renderer debugging port) — doable but app-specific
//     and brittle;
//   - it leaves the inspector open on the app afterwards.
// So this is implemented as an opt-in, best-effort probe, never the default,
// and the reliable paths above are preferred. On Linux here it is exercisable.
export async function tryEnableNodeInspector(target, { answers = p => portAnswers(p), signal = (pid, s) => process.kill(pid, s), port = 9229, waitMs = 2500 } = {}) {
  if (process.platform === "win32") return { ok: false, reason: "no SIGUSR1 on Windows; process._debugProcess needs the inspect fuse and a native call" };
  if (await answers(port)) return { ok: false, reason: `127.0.0.1:${port} already busy; not assuming it's this app` };
  try { signal(target.pid, "SIGUSR1"); } catch (e) { return { ok: false, reason: `couldn't signal pid ${target.pid}: ${e.message}` }; }
  const end = Date.now() + waitMs;
  while (Date.now() < end) {
    if (await answers(port)) return { ok: true, port, caveat: "This is the Electron MAIN process Node inspector, not a renderer. Driving the UI from here is app-specific and leaves the inspector open." };
    await new Promise(r => setTimeout(r, 150));
  }
  return { ok: false, reason: "sent SIGUSR1 but no inspector appeared (the EnableNodeCliInspectArguments fuse is likely off)" };
}

// ---- the relaunch offer (never executed here) -----------------------------

export function buildRelaunch(target, args = [], platform = process.platform) {
  const exe = target?.exe || args[0] || null;
  // Strip any origin-widening switches the app had; add a port we pick at run
  // time (the UI/service runs this, not the adapter).
  const keep = (args.slice(1)).filter(a => !/^--?(remote-(debugging-(address|port|pipe)|allow-origins))\b/i.test(a));
  return {
    exe,
    args: [...keep, "--remote-debugging-port=0"], // 0 ⇒ Chromium picks a free port and writes DevToolsActivePort
    note: "Reopen the app with a private local debugging port; Morse reads the chosen port from DevToolsActivePort. No app files are modified.",
    reversible: true,
  };
}

// ---- tiny port prober (loopback) ------------------------------------------

export function portAnswers(port, host = "127.0.0.1", timeoutMs = 400) {
  return new Promise(resolve => {
    const sock = net.connect({ port, host });
    const done = v => { sock.destroy(); resolve(v); };
    sock.setTimeout(timeoutMs, () => done(false));
    sock.once("connect", () => done(true));
    sock.once("error", () => done(false));
  });
}

export async function pickFreePort(range = [9333, 9399]) {
  for (let p = range[0]; p <= range[1]; p++) {
    const free = await new Promise(resolve => {
      const srv = net.createServer();
      srv.once("error", () => resolve(false));
      srv.listen({ port: p, host: "127.0.0.1", exclusive: true }, () => srv.close(() => resolve(true)));
    });
    if (free) return p;
  }
  throw new Error(`no free port in ${range[0]}-${range[1]}`);
}

// Resolve the browser-level webSocketDebuggerUrl for a port (from /json/version).
export async function browserWsUrl(port, ms = 2000) {
  const v = await httpVersion(port, ms);
  return v.webSocketDebuggerUrl || `ws://127.0.0.1:${port}/devtools/browser`;
}
