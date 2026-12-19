// Finding a debugging endpoint on an ALREADY-RUNNING Chromium-family app, and,
// only when the person agrees, reopening the app once with one. Internal to the
// web adapter.
//
// What works, in order:
//   1. The app already exposes an endpoint:
//      - a --remote-debugging-port=N on the running app's command line, or
//      - a DevToolsActivePort file in its user-data dir (Chromium writes
//        "<port>\n<browser ws path>" there while remote debugging is on). The
//        file outlives a crash, and the port may since belong to another
//        process, so it only counts when /json/version on that port names the
//        same browser ws path.
//   2. Nothing exposed: { needsRelaunch, relaunch } — a plan to reopen the app
//      once with a local debugging port. The adapter never runs it; the service
//      does, only after the person says yes.
//
// There is no reliable way to switch a renderer's DevTools endpoint on inside a
// running app without restarting it. (SIGUSR1 opens only the Electron MAIN
// process's Node inspector, only when the app's inspect fuse is on, and kills a
// process that has no handler for it; it is deliberately not used.)
//
// Loopback only. Nothing here modifies app files or signatures. A debugging
// port on 127.0.0.1 is reachable by other local processes while the app runs;
// the relaunch note says so.

import { readFileSync, existsSync } from "node:fs";
import { execFile } from "node:child_process";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { httpVersion } from "./transport.js";
import { psArgs } from "../../shared/powershell.js";

const execText = (file, args, timeout = 5000) => new Promise(resolve => {
  execFile(file, args, { encoding: "utf8", timeout, windowsHide: true, maxBuffer: 4 << 20 }, (err, out) => resolve(err ? null : out));
});

// ---- the running app's command line ---------------------------------------

// Linux: the argv of a pid from /proc/<pid>/cmdline, or null.
//
// Chromium (and Electron) rewrite their process title on Linux: the cmdline
// then reads as ONE string, the arguments joined by spaces, with no NUL
// between them. Taken as one argument, a relaunch would drop every switch the
// app was started with (its --user-data-dir, --no-sandbox…) and the reopened
// app would not be the same app. Such a title is split back into arguments.
export function linuxArgv(pid, read = p => readFileSync(p), exists = existsSync) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    const argv = String(read(`/proc/${pid}/cmdline`)).split("\0").filter(Boolean);
    return argv.length === 1 && /\s/.test(argv[0]) && !exists(argv[0]) ? splitTitle(argv[0], exists) : argv;
  } catch { return null; }
}

// A rewritten process title (or macOS ps's line) back into argv. A new
// argument starts at every token that begins with "-" or looks like a URL;
// any other token continues the argument before it when together they name a
// path that exists (or whose folder does): a switch's value with a space in it
// (--user-data-dir=/Users/A B/profile) or an absolute file path
// (/Users/A B/notes.txt). Otherwise it starts a new argument. argv[0] is the longest prefix that is an existing file.
export function splitTitle(title, exists = existsSync) {
  const tokens = String(title).trim().split(/ +/);
  let i = 1;
  for (let j = tokens.length; j > 1; j--) if (exists(tokens.slice(0, j).join(" "))) { i = j; break; }
  const out = [tokens.slice(0, i).join(" ")];
  for (const tok of tokens.slice(i)) {
    const prev = out.length > 1 ? out[out.length - 1] : null;
    const value = prev && /^--?[\w-]+=/.test(prev) ? prev.slice(prev.indexOf("=") + 1) : null;
    const plain = (t) => !/^-/.test(t) && !/^[a-z][\w+.-]*:/i.test(t);   // not a switch, not a URL
    const continues = plain(tok) && (value != null
      ? exists(`${value} ${tok}`) || exists(path.dirname(`${value} ${tok}`)) && !exists(value)
      // a file argument with a space in its path (absolute paths only: a
      // relative name's folder is the current one, which always exists)
      : prev != null && plain(prev) && path.isAbsolute(prev) && (exists(`${prev} ${tok}`) || exists(path.dirname(`${prev} ${tok}`)) && !exists(prev)));
    if (continues) out[out.length - 1] = `${prev} ${tok}`;
    else out.push(tok);
  }
  return out;
}

// macOS: ps joins the arguments with spaces, as a rewritten title on Linux
// does, so it is split back the same way. Without this a relaunch kept only
// the --switches, and the page or file the app was opened with was lost: the
// reopened browser came back on its new-tab page (seen on the macOS runner).
// argv[0] is the app's executable when the line starts with it (its path has
// spaces: "Google Chrome.app/Contents/MacOS/Google Chrome").
export function darwinArgv(cmd, exe = null, exists = existsSync) {
  const s = String(cmd ?? "").trim();
  if (!s) return null;
  const known = exe && (s === exe || s.startsWith(exe + " "));
  return splitTitle(s, known ? (p) => p === exe || exists(p) : exists);
}

// The command line of a pid as one string (read-only), or "".
//   linux  /proc/<pid>/cmdline joined by spaces
//   darwin ps -ww -o command=
//   win32  Win32_Process.CommandLine
export async function commandLine(pid, { platform = process.platform, read = p => readFileSync(p), run = execText } = {}) {
  if (!Number.isInteger(pid) || pid <= 0) return "";
  try {
    if (platform === "linux") return (linuxArgv(pid, read) || []).join(" ");
    if (platform === "darwin") return ((await run("ps", ["-ww", "-o", "command=", "-p", String(pid)])) || "").trim();
    if (platform === "win32") {
      const q = `(Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').CommandLine`;
      return ((await run("powershell", psArgs(q))) || "").trim();
    }
  } catch {}
  return "";
}

// Windows: a command line back into argv, by the rules Windows programs
// themselves use to split theirs (CommandLineToArgvW / the C runtime), so a
// relaunch keeps every argument the app was started with exactly: a URL or a
// file to open, and a --user-data-dir="C:\\Users\\A B\\profile" whose quotes
// are not part of the path.
//   argv[0]: up to the closing quote when quoted, else to the first space.
//   then: 2n backslashes + " → n backslashes and a quote that opens/closes;
//         2n+1 backslashes + " → n backslashes and a literal quote;
//         "" inside quotes → a literal quote; other backslashes are literal.
export function windowsArgv(cmd) {
  const s = String(cmd ?? "");
  const out = [];
  let i = 0;
  const n = s.length;
  while (i < n && /\s/.test(s[i])) i++;
  if (i >= n) return out;
  if (s[i] === '"') { const end = s.indexOf('"', i + 1); out.push(end < 0 ? s.slice(i + 1) : s.slice(i + 1, end)); i = end < 0 ? n : end + 1; }
  else { let j = i; while (j < n && !/\s/.test(s[j])) j++; out.push(s.slice(i, j)); i = j; }
  for (;;) {
    while (i < n && /\s/.test(s[i])) i++;
    if (i >= n) return out;
    let arg = "", quoted = false;
    while (i < n && (quoted || !/\s/.test(s[i]))) {
      if (s[i] === "\\") {
        let k = i; while (k < n && s[k] === "\\") k++;
        const count = k - i;
        if (s[k] === '"') { arg += "\\".repeat(count >> 1); if (count & 1) { arg += '"'; i = k + 1; } else i = k; }
        else { arg += "\\".repeat(count); i = k; }
      } else if (s[i] === '"') {
        if (quoted && s[i + 1] === '"') { arg += '"'; i += 2; }
        else { quoted = !quoted; i++; }
      } else arg += s[i++];
    }
    out.push(arg);
  }
}

// A --remote-debugging-port already on the command line → its port, or null.
// Port 0 ("pick one") is not a port we can use; DevToolsActivePort has it.
export function portFromCommandLine(cmd = "") {
  const m = /(?:^|\s)--?remote-debugging-port(?:=|\s+)(\d+)(?=\s|$)/.exec(cmd);
  const p = m ? Number(m[1]) : 0;
  return p > 0 && p < 65536 ? p : null;
}

// The --user-data-dir on the command line, if any. ps output on macOS does not
// quote paths with spaces, so a value runs to the next " --" switch.
export function userDataDirFromCommandLine(cmd = "") {
  const m = /(?:^|\s)--?user-data-dir(?:=|\s+)(?:"([^"]+)"|(.+?))(?=\s--|$)/.exec(cmd);
  return m ? (m[1] || m[2]).trim() : null;
}

// DevToolsActivePort: first line the port, second the browser ws path.
export function readDevToolsActivePort(userDataDir, { read = p => readFileSync(p, "utf8") } = {}) {
  try {
    const lines = String(read(path.join(userDataDir, "DevToolsActivePort"))).trim().split(/\r?\n/);
    const port = Number(lines[0]);
    if (port > 0 && port < 65536) return { port, wsPath: lines[1] || null };
  } catch {}
  return null;
}

// Default user-data dirs for an app name, where DevToolsActivePort may sit
// (Electron's userData is <appData>/<app name>).
export function defaultUserDataDirs(appName, platform = process.platform, { home = os.homedir(), env = process.env } = {}) {
  if (!appName) return [];
  const names = [...new Set([appName, appName.replace(/\s+/g, ""), appName.toLowerCase()])];
  const pp = platform === "win32" ? path.win32 : path.posix; // that OS's paths, whatever this one is
  const roots = platform === "darwin" ? [pp.join(home, "Library", "Application Support")]
    : platform === "win32" ? [env.APPDATA || pp.join(home, "AppData", "Roaming"), env.LOCALAPPDATA || pp.join(home, "AppData", "Local")]
    : [env.XDG_CONFIG_HOME || pp.join(home, ".config")];
  return roots.flatMap(r => names.map(n => pp.join(r, n)));
}

// ---- the endpoint ---------------------------------------------------------

// What /json/version says on a loopback port: { wsUrl, browser } or null.
export async function versionAt(port, ms = 3000) {
  try {
    const v = await httpVersion(port, ms);
    return v && typeof v.webSocketDebuggerUrl === "string" ? { wsUrl: v.webSocketDebuggerUrl, browser: v.Browser || null } : null;
  } catch { return null; }
}

// { ok:true, port, wsUrl, how } | { ok:false, needsRelaunch:true, relaunch, reason }
// opts (tests): commandLine (string), read, version(port)->{wsUrl}|null,
//               dirs (user-data dirs to look in)
export async function discoverEndpoint(target, opts = {}) {
  const platform = opts.platform || target?.platform || process.platform;
  const version = opts.version || (p => versionAt(p));

  let argv = opts.argv ?? (platform === "linux" ? linuxArgv(target?.pid, opts.read) : null);
  const cmd = opts.commandLine ?? (argv ? argv.join(" ") : await commandLine(target?.pid, { platform }));
  // Windows keeps the command line as one string, but splits it by fixed rules.
  if (!argv && platform === "win32" && cmd) argv = windowsArgv(cmd);
  if (!argv && platform === "darwin" && cmd) argv = darwinArgv(cmd, target?.exe, opts.exists);

  const cmdPort = portFromCommandLine(cmd);
  // Running with a port that nothing answers on: the app took it away itself
  // (some Electron apps keep it only in their dev or beta builds).
  let portIgnored = null;
  if (cmdPort) {
    const v = await version(cmdPort);
    if (v) return { ok: true, port: cmdPort, wsUrl: v.wsUrl, how: "the --remote-debugging-port the app is running with" };
    portIgnored = cmdPort;
  }

  const dirs = opts.dirs || [userDataDirFromCommandLine(cmd), ...defaultUserDataDirs(target?.name, platform)].filter(Boolean);
  for (const dir of dirs) {
    const found = readDevToolsActivePort(dir, opts.read ? { read: opts.read } : {});
    if (!found) continue;
    const v = await version(found.port);
    // A stale file from an earlier run points at a port someone else may hold.
    if (v && (!found.wsPath || new URL(v.wsUrl).pathname === "/" + found.wsPath.replace(/^\/+/, ""))) {
      return { ok: true, port: found.port, wsUrl: v.wsUrl, how: `DevToolsActivePort in ${dir}` };
    }
  }

  return {
    ok: false,
    needsRelaunch: true,
    ...(portIgnored && { portIgnored }),
    relaunch: buildRelaunch(target, { cmd, argv, port: opts.relaunchPort || await pickFreePort() }),
    reason: "This app isn't exposing a local debugging endpoint. Morse can reopen it once with a local debugging port; that's your choice.",
  };
}

// ---- the one-time relaunch plan --------------------------------------------

// { exe, args, app, note }: reopen `exe` with `args`. The caller (the service,
// after the person said yes) closes the app and starts this; then the new
// process's command line carries the port, and discoverEndpoint finds it.
// args are the app's own arguments (exact on Linux and Windows; on macOS split
// back from ps's line, see darwinArgv; from a bare command line string, only
// its --switches), minus any debugging or origin-widening switch it had, plus
// our port. Recent Google
// Chrome ignores the switch on its default profile by design; then the port
// never answers and the caller reports that.
export function buildRelaunch(target, { cmd = "", argv = null, port } = {}) {
  const exe = target?.exe || null;
  let args = [];
  if (Array.isArray(argv) && argv.length) args = argv.slice(1);
  else if (typeof cmd === "string" && cmd) {
    args = (cmd.match(/(?:^|\s)(--?[A-Za-z][\w-]*(?:=(?:"[^"]*"|\S+))?)/g) || []).map(s => s.trim());
  }
  args = args.filter(a => !/^--?(remote-debugging-(address|port|pipe)|remote-allow-origins|type)\b/i.test(a));
  if (Number.isInteger(port) && port > 0) args.push(`--remote-debugging-port=${port}`);
  return {
    exe,
    args,
    app: target?.name || null,
    note: "Morse closes the app (as if you quit it) and opens it again with a debugging port on 127.0.0.1, then changes it live. No app files are modified. Other programs on this computer can reach that port while the app runs; quitting the app closes it.",
  };
}

// A free loopback port, chosen by the OS.
export function pickFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen({ port: 0, host: "127.0.0.1" }, () => { const { port } = srv.address(); srv.close(() => resolve(port)); });
  });
}
