// The injectable host context. Every filesystem read and every process/shell
// query in the targets area goes through one of these, so macOS and Windows
// discovery and classification run against fixture trees on Linux CI, and the
// real implementation is the only place that touches the actual machine.
//
// Two halves:
//   fs-like:  exists / isDir / readdir / read / readRange / realpath / size
//             — rooted at `root` (a fixture tree) when given, like v1
//             daemon/apps.js's hostContext.
//   process:  listProcesses / activeWindowPid / exePath / processOwner /
//             windowInfo — and `run(file, args)` for the occasional shell-out
//             (codesign, plutil, osascript, PowerShell, xdotool/xprop).
//
// Read-only throughout: it reads process tables and the first bytes of files.
// It never attaches, maps memory, or writes anything.

import { execFileSync } from "node:child_process";
import {
  existsSync, readdirSync, statSync, realpathSync,
  openSync, readSync, closeSync, fstatSync, constants as fsc,
} from "node:fs";
import os from "node:os";
import path from "node:path";

export const READ_MAX = 8 * 1024 * 1024;

function openRegular(f) {
  const fd = openSync(f, fsc.O_RDONLY | (fsc.O_NONBLOCK || 0));
  try { if (!fstatSync(fd).isFile()) throw new Error("not a file"); }
  catch (e) { closeSync(fd); throw e; }
  return fd;
}
function readAtFd(fd, start, length) {
  const b = Buffer.alloc(length);
  let n = 0;
  while (n < length) { const got = readSync(fd, b, n, length - n, start + n); if (!got) break; n += got; }
  return b.subarray(0, n);
}

const defaultRun = (file, args, { timeout = 4000 } = {}) => {
  try { return execFileSync(file, args, { encoding: "utf8", timeout, windowsHide: true }); }
  catch { return null; }
};

// createHost({ platform, env, home, root, fs, run, proc }) — all optional.
//   fs:   override any of exists/isDir/readdir/read/readRange/realpath/size
//   run:  override the shell-out used for codesign/plutil/osascript/...
//   proc: override any of listProcesses/activeWindowPid/exePath/processOwner/
//         windowInfo (fixtures inject these to simulate a running machine)
export function createHost(over = {}) {
  const platform = over.platform || process.platform;
  const env = over.env || process.env;
  const home = over.home || os.homedir();
  const root = over.root || "";
  const pp = platform === "win32" ? path.win32 : path.posix;
  const run = over.run || defaultRun;

  const real = p => {
    if (!root) return p;
    if (platform === "win32") return path.join(root, ...String(p).replace(/^([A-Za-z]):/, "$1").split(/[\\/]+/).filter(Boolean));
    return path.join(root, p);
  };

  const realFs = {
    exists: p => existsSync(real(p)),
    isDir: p => { try { return statSync(real(p)).isDirectory(); } catch { return false; } },
    readdir: p => { try { return readdirSync(real(p)); } catch { return []; } },
    read: (p, max = READ_MAX) => {
      try {
        const fd = openRegular(real(p));
        try { const size = fstatSync(fd).size; return size > max ? null : readAtFd(fd, 0, size); }
        finally { closeSync(fd); }
      } catch { return null; }
    },
    readRange: (p, start, length) => {
      try { const fd = openRegular(real(p)); try { return readAtFd(fd, start, length); } finally { closeSync(fd); } }
      catch { return null; }
    },
    realpath: p => {
      try {
        const r = realpathSync(real(p));
        if (!root) return r;
        const rootReal = realpathSync(root);
        if (!r.startsWith(rootReal)) return p;
        const parts = path.relative(rootReal, r).split(path.sep);
        return platform === "win32" ? `${parts[0]}:\\${parts.slice(1).join("\\")}` : "/" + parts.join("/");
      } catch { return p; }
    },
    size: p => { try { return statSync(real(p)).size; } catch { return null; } },
  };
  const fs = { ...realFs, ...(over.fs || {}) };

  const host = {
    platform, env, home, root, pp, real, run, ...fs,
    process: { ...defaultProc(platform, run, env), ...(over.proc || {}) },
  };

  host.var = name => env[name] || {
    LOCALAPPDATA: pp.join(home, "AppData", "Local"),
    APPDATA: pp.join(home, "AppData", "Roaming"),
    ProgramFiles: "C:\\Program Files",
    "ProgramFiles(x86)": "C:\\Program Files (x86)",
    ProgramData: "C:\\ProgramData",
    SystemRoot: "C:\\Windows",
    USERPROFILE: home,
  }[name] || "";
  host.expand = p => String(p).replace(/%([^%]+)%/g, (_, v) => host.var(v));
  host.currentUser = () => {
    try { return os.userInfo().username || (platform === "win32" ? env.USERNAME : env.USER) || null; }
    catch { return (platform === "win32" ? env.USERNAME : env.USER) || null; }
  };
  return host;
}

// ---- real process/window queries -----------------------------------------
// Each is best-effort and returns null on failure; fixtures override them.
function defaultProc(platform, run, env) {
  return {
    // [{ pid, ppid, exe, cmd }]
    listProcesses() {
      try {
        if (platform === "win32") {
          const q = "[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-CimInstance Win32_Process | " +
            "Select-Object ProcessId,ParentProcessId,ExecutablePath,CommandLine | ConvertTo-Json -Compress";
          const out = run("powershell", ["-NoProfile", "-NonInteractive", "-Command", q], { timeout: 20000 });
          return parseWinProcesses((out || "").replace(/^\uFEFF/, ""));
        }
        return parsePs(run("ps", ["-A", "-ww", "-o", "pid=,ppid=,command="], { timeout: 8000 }) || "");
      } catch { return []; }
    },
    activeWindowPid() {
      if (platform === "darwin") {
        const out = run("osascript", ["-e", 'tell application "System Events" to get unix id of first process whose frontmost is true']);
        const n = Number((out || "").trim());
        return Number.isInteger(n) && n > 0 ? n : null;
      }
      if (platform === "win32") {
        const ps = [
          "$s=@'", "using System;using System.Runtime.InteropServices;",
          "public class W{[DllImport(\"user32.dll\")]public static extern IntPtr GetForegroundWindow();",
          "[DllImport(\"user32.dll\")]public static extern uint GetWindowThreadProcessId(IntPtr h,out uint p);}",
          "'@", "Add-Type $s",
          "$p=0;[void][W]::GetWindowThreadProcessId([W]::GetForegroundWindow(),[ref]$p);$p",
        ].join("\n");
        const n = Number((run("powershell", ["-NoProfile", "-NonInteractive", "-Command", ps]) || "").trim());
        return Number.isInteger(n) && n > 0 ? n : null;
      }
      if (env.WAYLAND_DISPLAY && !env.DISPLAY) return null;
      const byId = (run("xdotool", ["getactivewindow", "getwindowpid"]) || "").trim();
      if (byId && Number(byId) > 0) return Number(byId);
      const win = (run("xdotool", ["getactivewindow"]) || "").trim();
      if (win) {
        const prop = run("xprop", ["-id", win, "_NET_WM_PID"]);
        const m = prop && /_NET_WM_PID\D+(\d+)/.exec(prop);
        if (m) return Number(m[1]);
      }
      return null;
    },
    exePath(pid, row) {
      if (platform === "win32") return row?.exe || argv0(row?.cmd) || "";
      if (platform === "linux") {
        const link = (run("readlink", ["-f", `/proc/${pid}/exe`]) || "").trim();
        if (link) return link;
      }
      if (platform === "darwin") {
        const p = (run("ps", ["-p", String(pid), "-o", "comm="]) || "").trim();
        if (p) return p;
      }
      return argv0(row?.cmd) || "";
    },
    processOwner(pid) {
      if (platform === "win32") {
        const out = run("powershell", ["-NoProfile", "-NonInteractive", "-Command",
          `(Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}' | Invoke-CimMethod -MethodName GetOwner).User`]);
        return (out || "").trim() || null;
      }
      return (run("ps", ["-o", "user=", "-p", String(pid)]) || "").trim() || null;
    },
    // { title, bounds:{x,y,width,height}, display } or null (no visible window).
    windowInfo(pid) {
      if (platform === "linux") {
        if (env.WAYLAND_DISPLAY && !env.DISPLAY) return null;
        const ids = (run("xdotool", ["search", "--pid", String(pid)]) || "").split(/\s+/).filter(Boolean);
        const id = ids[0];
        if (!id) return null;
        const geom = run("xdotool", ["getwindowgeometry", "--shell", id]);
        const title = (run("xdotool", ["getwindowname", id]) || "").trim() || null;
        const b = parseLinuxGeometry(geom);
        return b ? { title, bounds: b, display: null } : (title ? { title, bounds: null, display: null } : null);
      }
      // macOS/Windows real window geometry is best handled by the shell/overlay;
      // fixtures override this. Returning null is honest here.
      return null;
    },
  };
}

const argv0 = cmd => {
  if (!cmd) return "";
  const s = String(cmd).trim();
  if (s[0] === '"') return s.slice(1, s.indexOf('"', 1));
  return s.split(/\s+/)[0];
};

export function parsePs(text) {
  return String(text).split("\n").map(l => l.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/)).filter(Boolean)
    .map(m => ({ pid: Number(m[1]), ppid: Number(m[2]), cmd: m[3], exe: "" }));
}
export function parseWinProcesses(json) {
  let list;
  try { list = JSON.parse(json); } catch { return []; }
  if (!Array.isArray(list)) list = [list];
  return list.filter(Boolean).map(p => ({ pid: p.ProcessId, ppid: p.ParentProcessId, exe: p.ExecutablePath || "", cmd: p.CommandLine || p.ExecutablePath || "" }));
}
export function parseLinuxGeometry(out) {
  if (!out) return null;
  const get = k => { const m = new RegExp(`^${k}=(-?\\d+)`, "m").exec(out); return m ? Number(m[1]) : null; };
  const x = get("X"), y = get("Y"), width = get("WIDTH"), height = get("HEIGHT");
  if ([x, y, width, height].some(v => v == null)) return null;
  return width > 0 && height > 0 ? { x, y, width, height } : null;
}
