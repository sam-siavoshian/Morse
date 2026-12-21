// The injectable host. Every file read and every process or window query in
// src/targets goes through one of these, so the macOS and Windows logic runs
// against in-memory fixtures on Linux CI, and this file is the only place that
// touches the real machine.
//
//   fs half:       exists / isDir / readdir / read / readRange / stat
//   process half:  listProcesses / exePath / processOwner / activeWindow /
//                  windowInfo
//   run(file, args, { timeout, all })   the occasional shell-out (ps, codesign,
//                  PowerShell, tasklist, osascript, xdotool)
//   currentUser()  { uid, name } of the user Morse runs as
//
// Read-only throughout: it reads process tables and file bytes. It never
// attaches to a process, maps memory, or writes anything.

import { spawnSync } from "node:child_process";
import {
  existsSync, readdirSync, statSync, readlinkSync,
  openSync, readSync, closeSync, fstatSync, constants as fsc,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { psArgs } from "../shared/powershell.js";

export const READ_MAX = 8 * 1024 * 1024;

// run(file, args, { timeout, all }) → string or null.
//   default: stdout when the program exits 0, else null.
//   all:     stdout + stderr whatever the exit code (codesign writes its report
//            to stderr and exits 1 for an unsigned file); null only when the
//            program couldn't be started or timed out.
// stdio is always piped, so a failing helper never writes into the daemon's
// own stderr.
export function defaultRun(file, args, { timeout = 4000, all = false } = {}) {
  const r = spawnSync(file, args, { encoding: "utf8", timeout, windowsHide: true, stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 << 20 });
  if (r.error) return null;
  if (all) return `${r.stdout || ""}${r.stderr || ""}`;
  return r.status === 0 ? r.stdout : null;
}

function openRegular(f) {
  const fd = openSync(f, fsc.O_RDONLY | (fsc.O_NONBLOCK || 0));
  try { if (!fstatSync(fd).isFile()) throw new Error("not a regular file"); }
  catch (e) { closeSync(fd); throw e; }
  return fd;
}
function readAt(fd, start, length) {
  const b = Buffer.alloc(length);
  let n = 0;
  while (n < length) { const got = readSync(fd, b, n, length - n, start + n); if (!got) break; n += got; }
  return b.subarray(0, n);
}

const realFs = {
  exists: p => existsSync(p),
  isDir: p => { try { return statSync(p).isDirectory(); } catch { return false; } },
  readdir: p => { try { return readdirSync(p); } catch { return []; } },
  // The whole file, or null when it's missing, not a regular file, or > max.
  read: (p, max = READ_MAX) => {
    try {
      const fd = openRegular(p);
      try { const { size } = fstatSync(fd); return size > max ? null : readAt(fd, 0, size); }
      finally { closeSync(fd); }
    } catch { return null; }
  },
  readRange: (p, start, length) => {
    try { const fd = openRegular(p); try { return readAt(fd, start, length); } finally { closeSync(fd); } }
    catch { return null; }
  },
  stat: p => { try { const s = statSync(p); return { size: s.size, mtimeMs: s.mtimeMs }; } catch { return null; } },
};

// createHost({ platform, env, fs, run, proc, user }) — every field optional.
//   fs:   override any of the fs half (fixtures pass an in-memory tree)
//   run:  override the shell-out
//   proc: override any of the process half (fixtures simulate a machine)
//   user: override currentUser() → { uid, name }
export function createHost(over = {}) {
  const platform = over.platform || process.platform;
  const env = over.env || process.env;
  const run = over.run || defaultRun;
  const pp = platform === "win32" ? path.win32 : path.posix;
  const user = over.user || realUser(platform, env);
  return {
    platform, env, pp, run,
    ...realFs, ...(over.fs || {}),
    process: { ...realProc(platform, run, env), ...(over.proc || {}) },
    currentUser: () => user,
  };
}

// posix: the numeric uid (what ps and /proc report); win32: the user name.
function realUser(platform, env) {
  let name = null;
  try { name = os.userInfo().username || null; } catch { name = (platform === "win32" ? env.USERNAME : env.USER) || null; }
  const uid = platform === "win32" ? name : (typeof process.getuid === "function" ? process.getuid() : null);
  return { uid, name };
}

// ---- the real process / window queries ------------------------------------
// Each is best-effort and returns null / "" / [] on failure.

function realProc(platform, run, env) {
  const noX = () => platform === "linux" && !env.DISPLAY;
  return {
    // [{ pid, ppid, uid, exe, cmd }]. uid is a number on posix and a user name
    // on Windows (null when unknown); exe is "" when it can't be read here.
    // Windows user names cost a second, slow call (tasklist /v), so they are
    // read only when asked for ({ owners: true }); the watcher's frequent
    // listing doesn't need them.
    listProcesses({ owners = false } = {}) {
      if (platform === "win32") {
        // Windowed: the process has a top-level window (Get-Process's
        // MainWindowHandle), which tells an app in System32 from OS plumbing.
        const q = "$w=@{}; Get-Process | Where-Object { $_.MainWindowHandle -ne 0 } | ForEach-Object { $w[[int]$_.Id]=$true }\n" +
          "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,ExecutablePath,CommandLine,SessionId," +
          "@{n='Windowed';e={[bool]$w[[int]$_.ProcessId]}} | ConvertTo-Json -Compress";
        const rows = parseWinProcesses(run("powershell", psArgs(q), { timeout: 20000 }) || "");
        if (owners) {
          const users = parseTasklist(run("tasklist", ["/v", "/fo", "csv", "/nh"], { timeout: 20000 }) || "");
          for (const r of rows) r.uid = users.get(r.pid) ?? null;
        }
        return rows;
      }
      const rows = parsePs(run("ps", ["-A", "-ww", "-o", "pid=,ppid=,uid=,command="], { timeout: 8000 }) || "");
      if (platform === "darwin") {
        // comm is the full executable path on macOS; it is listed alone because
        // both it and command can contain spaces.
        const comm = parsePsComm(run("ps", ["-A", "-o", "pid=,comm="], { timeout: 8000 }) || "");
        for (const r of rows) r.exe = comm.get(r.pid) || "";
      } else if (platform === "linux") {
        for (const r of rows) r.exe = linuxExe(r.pid);
      }
      return rows;
    },
    exePath(pid, row) {
      if (row?.exe) return row.exe;
      if (platform === "linux") return linuxExe(pid);
      if (platform === "darwin") return (run("ps", ["-p", String(pid), "-o", "comm="]) || "").trim();
      return "";
    },
    // The owner of one pid when the listing didn't carry it (same units as uid).
    processOwner(pid) {
      if (platform === "win32") return null;
      const out = (run("ps", ["-o", "uid=", "-p", String(pid)]) || "").trim();
      return /^\d+$/.test(out) ? Number(out) : null;
    },
    // { pid, window } for the window that has focus, or null.
    activeWindow() {
      if (platform === "darwin") {
        const n = Number((run("osascript", ["-e", 'tell application "System Events" to get unix id of first process whose frontmost is true']) || "").trim());
        return Number.isInteger(n) && n > 0 ? { pid: n, window: null } : null;
      }
      if (platform === "win32") {
        const ps = [
          "$s=@'", "using System;using System.Runtime.InteropServices;",
          "public class W{[DllImport(\"user32.dll\")]public static extern IntPtr GetForegroundWindow();",
          "[DllImport(\"user32.dll\")]public static extern uint GetWindowThreadProcessId(IntPtr h,out uint p);}",
          "'@", "Add-Type $s",
          "$p=0;[void][W]::GetWindowThreadProcessId([W]::GetForegroundWindow(),[ref]$p);$p",
        ].join("\n");
        const n = Number((run("powershell", psArgs(ps), { timeout: 10000 }) || "").trim());
        return Number.isInteger(n) && n > 0 ? { pid: n, window: null } : null;
      }
      if (noX()) return null; // pure Wayland exposes no other app's window
      const id = (run("xdotool", ["getactivewindow"]) || "").trim();
      if (!id) return null;
      let pid = Number((run("xdotool", ["getwindowpid", id]) || "").trim());
      if (!(pid > 0)) pid = Number(/_NET_WM_PID\D+(\d+)/.exec(run("xprop", ["-id", id, "_NET_WM_PID"]) || "")?.[1]);
      return pid > 0 ? { pid, window: x11Window(run, id) } : null;
    },
    // The pids that show a window of their own: the apps a person can see and
    // switch to, not daemons and command-line tools. A Set, or null when it
    // can't be read here (then every app counts).
    visiblePids() {
      const pids = (out) => {
        const s = new Set(String(out || "").split(/[\s,]+/).map(Number).filter((n) => Number.isInteger(n) && n > 0));
        return s.size ? s : null;
      };
      if (platform === "darwin") {
        // Launch Services (lsappinfo): every app with a Dock icon or a menu bar
        // item, in one call of well under a tenth of a second that needs no
        // Automation permission. System Events took several times as long
        // (and starts itself first); it answers only when lsappinfo can't.
        return parseLsappinfo(run("/usr/bin/lsappinfo", ["list"], { timeout: 4000 }) || "")
          || pids(run("osascript", ["-e", 'tell application "System Events" to get unix id of every process whose background only is false']));
      }
      if (platform === "win32") {
        return pids(run("powershell", psArgs("Get-Process | Where-Object { $_.MainWindowHandle -ne 0 } | ForEach-Object { $_.Id }"), { timeout: 10000 }));
      }
      if (noX()) return null;
      // wmctrl lists every window with its pid in one call; xdotool needs one
      // call per window, so at most 200.
      const wm = run("wmctrl", ["-lp"]);
      if (wm) return pids(wm.split("\n").map((l) => l.trim().split(/\s+/)[2]).join(" "));
      const ids = (run("xdotool", ["search", "--onlyvisible", "--name", "."]) || "").split(/\s+/).filter(Boolean).slice(0, 200);
      return pids(ids.map((id) => run("xdotool", ["getwindowpid", id]) || "").join(" "));
    },
    // The first visible window of a pid: { title, bounds, display } or null.
    // macOS and Windows return null here: reading another app's window there
    // needs Accessibility / UI Automation, which the desktop shell owns.
    windowInfo(pid) {
      if (platform !== "linux" || noX()) return null;
      const id = (run("xdotool", ["search", "--onlyvisible", "--pid", String(pid)]) || "").split(/\s+/).find(Boolean);
      return id ? x11Window(run, id) : null;
    },
  };
}

function linuxExe(pid) {
  try { return readlinkSync(`/proc/${pid}/exe`).replace(/ \(deleted\)$/, ""); } catch { return ""; }
}

function x11Window(run, id) {
  const bounds = parseLinuxGeometry(run("xdotool", ["getwindowgeometry", "--shell", id]));
  const title = (run("xdotool", ["getwindowname", id]) || "").trim() || null;
  return bounds || title ? { title, bounds, display: null } : null;
}

// ---- pure parsers (exported for tests) ------------------------------------

// `ps -o pid=,ppid=,uid=,command=` → rows (exe left for the caller to fill).
export function parsePs(text) {
  const out = [];
  for (const line of String(text).split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (m) out.push({ pid: Number(m[1]), ppid: Number(m[2]), uid: Number(m[3]), exe: "", cmd: m[4].trimEnd() });
  }
  return out;
}

// `lsappinfo list` → the pids of the apps a person can see and switch to (a
// Set), or null when it lists none. Foreground: a Dock icon; UIElement: a menu
// bar item or a window without a Dock icon (what System Events calls "not
// background only"). BackgroundOnly apps are left out.
export function parseLsappinfo(text) {
  const out = new Set();
  for (const line of String(text).split("\n")) {
    const m = /^\s*pid = (\d+)\b.*\btype="(Foreground|UIElement)"/.exec(line);
    if (m) out.add(Number(m[1]));
  }
  return out.size ? out : null;
}

// `ps -o pid=,comm=` → Map(pid → executable path).
export function parsePsComm(text) {
  const out = new Map();
  for (const line of String(text).split("\n")) {
    const m = /^\s*(\d+)\s+(.+?)\s*$/.exec(line);
    if (m) out.set(Number(m[1]), m[2]);
  }
  return out;
}

// Get-CimInstance Win32_Process | ConvertTo-Json → rows. A single process
// serialises as an object, not an array.
export function parseWinProcesses(json) {
  let list;
  try { list = JSON.parse(String(json).replace(/^﻿/, "")); } catch { return []; }
  if (!Array.isArray(list)) list = [list];
  return list.filter(p => p && Number.isInteger(p.ProcessId)).map(p => ({
    pid: p.ProcessId, ppid: p.ParentProcessId ?? null, uid: null,
    exe: p.ExecutablePath || "", cmd: p.CommandLine || p.ExecutablePath || "",
    ...(Number.isInteger(p.SessionId) && { session: p.SessionId }),
    ...(typeof p.Windowed === "boolean" && { windowed: p.Windowed }),
  }));
}

// `tasklist /v /fo csv /nh` → Map(pid → user name without the domain). "N/A"
// (a process this user can't query) is left out, i.e. unknown.
export function parseTasklist(csv) {
  const out = new Map();
  for (const line of String(csv).split(/\r?\n/)) {
    const cols = [...line.matchAll(/"((?:[^"]|"")*)"/g)].map(m => m[1].replace(/""/g, '"'));
    if (cols.length < 7) continue;
    const pid = Number(cols[1]);
    const user = cols[6];
    if (!Number.isInteger(pid) || !user || /^N\/A$/i.test(user)) continue;
    out.set(pid, user.split("\\").pop());
  }
  return out;
}

// `xdotool getwindowgeometry --shell` → { x, y, width, height } or null.
export function parseLinuxGeometry(out) {
  if (!out) return null;
  const get = k => { const m = new RegExp(`^${k}=(-?\\d+)`, "m").exec(out); return m ? Number(m[1]) : null; };
  const x = get("X"), y = get("Y"), width = get("WIDTH"), height = get("HEIGHT");
  if ([x, y, width, height].some(v => v == null)) return null;
  return width > 0 && height > 0 ? { x, y, width, height } : null;
}
