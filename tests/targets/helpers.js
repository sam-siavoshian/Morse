// Test helpers for src/targets: an in-memory host (path → Buffer map plus a
// simulated process table), builders for real binary headers, and fixture app
// trees for each platform.

import path from "node:path";
import { createHost } from "../../src/targets/index.js";

// ---- binary headers ---------------------------------------------------------

// ELF, little-endian. machine: 0x3e x86-64, 0xb7 aarch64.
export function elf({ bits = 64, machine = 0x3e } = {}) {
  const b = Buffer.alloc(64);
  b.set([0x7f, 0x45, 0x4c, 0x46, bits === 64 ? 2 : 1, 1]);
  b.writeUInt16LE(machine, 18);
  return b;
}

// Thin 64-bit Mach-O as it sits on disk (little-endian: bytes CF FA ED FE).
export function macho({ cpu = 0x0100000c } = {}) {
  const b = Buffer.alloc(32);
  b.writeUInt32LE(0xfeedfacf, 0);
  b.writeUInt32LE(cpu >>> 0, 4);
  return b;
}

// PE32+. `managed` sets the CLR runtime header (data directory 14).
export function pe({ machine = 0x8664, managed = false } = {}) {
  const b = Buffer.alloc(0x400);
  b.set([0x4d, 0x5a]);
  const off = 0x80;
  b.writeUInt32LE(off, 0x3c);
  b.writeUInt32BE(0x50450000, off);
  b.writeUInt16LE(machine, off + 4);
  b.writeUInt16LE(0x20b, off + 24);
  if (managed) b.writeUInt32LE(0x2008, off + 24 + 112 + 14 * 8);
  return b;
}

// An asar archive holding the given files (enough of the real format for the
// header reader: pickle sizes, JSON header, then file bytes).
export function asar(files) {
  const entries = {};
  const blobs = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const buf = Buffer.from(content);
    entries[name] = { size: buf.length, offset: String(offset) };
    blobs.push(buf);
    offset += buf.length;
  }
  const json = Buffer.from(JSON.stringify({ files: entries }));
  const padded = Buffer.concat([json, Buffer.alloc((4 - (json.length % 4)) % 4)]);
  const head = Buffer.alloc(16);
  head.writeUInt32LE(4, 0);
  head.writeUInt32LE(padded.length + 8, 4);
  head.writeUInt32LE(padded.length + 4, 8);
  head.writeUInt32LE(json.length, 12);
  return Buffer.concat([head, padded, ...blobs]);
}

// ---- in-memory host -----------------------------------------------------------

// makeHost({ platform, files, procs, active, windows, run, uid, owners })
//   files:   { "<abs path>": Buffer|string }  (directories are inferred)
//   procs:   [{ pid, ppid, uid, exe, cmd }] — uid defaults to the test user
//   active:  { pid, window } returned by activeWindow(), or null
//   windows: { [pid]: window } for windowInfo()
//   run:     (file, args, opts) => string|null  (codesign, PowerShell…)
//   uid:     the current user's uid (default 501; a name on win32)
export function makeHost({ platform = "linux", files = {}, procs = [], active = null, windows = {}, run, uid } = {}) {
  const pp = platform === "win32" ? path.win32 : path.posix;
  const me = uid ?? (platform === "win32" ? "tester" : 501);
  const norm = p => (platform === "win32" ? String(p).replace(/\//g, "\\") : String(p));
  const map = new Map(Object.entries(files).map(([k, v]) => [norm(k), Buffer.isBuffer(v) ? v : Buffer.from(String(v))]));
  const dirs = new Set();
  for (const k of map.keys()) for (let d = pp.dirname(k); d !== pp.dirname(d); d = pp.dirname(d)) dirs.add(d);

  const rows = procs.map(p => ({ uid: me, exe: "", cmd: p.exe || "", ...p }));
  return createHost({
    platform,
    env: platform === "linux" ? { DISPLAY: ":0" } : {},
    user: { uid: me, name: String(me) },
    run: run || (() => null),
    fs: {
      exists: p => map.has(norm(p)) || dirs.has(norm(p)),
      isDir: p => dirs.has(norm(p)),
      readdir: p => [...new Set([...map.keys(), ...dirs].filter(k => pp.dirname(k) === norm(p) && k !== norm(p)).map(k => pp.basename(k)))],
      read: p => map.get(norm(p)) ?? null,
      readRange: (p, start, length) => map.get(norm(p))?.subarray(start, start + length) ?? null,
      stat: p => (map.has(norm(p)) ? { size: map.get(norm(p)).length, mtimeMs: 1 } : dirs.has(norm(p)) ? { size: 0, mtimeMs: 1 } : null),
    },
    proc: {
      listProcesses: () => rows,
      exePath: (pid, row) => row?.exe || rows.find(r => r.pid === pid)?.exe || "",
      processOwner: pid => rows.find(r => r.pid === pid)?.uid ?? null,
      activeWindow: () => active,
      windowInfo: pid => windows[pid] || null,
    },
  });
}

// ---- fixture app trees ----------------------------------------------------------

export function plistXml(obj) {
  const val = v => typeof v === "boolean" ? `<${v}/>` : typeof v === "number" ? `<integer>${v}</integer>` : `<string>${v}</string>`;
  const body = Object.entries(obj).map(([k, v]) => `  <key>${k}</key>\n  ${val(v)}`).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0">\n<dict>\n${body}\n</dict>\n</plist>\n`;
}

// A macOS Electron app with a renderer helper bundle inside Frameworks.
export function macElectronBundle(root = "/Applications/Tunes.app") {
  return {
    [`${root}/Contents/Info.plist`]: plistXml({ CFBundleName: "Tunes", CFBundleIdentifier: "com.example.tunes", CFBundleShortVersionString: "1.4.2", CFBundleExecutable: "Tunes" }),
    [`${root}/Contents/MacOS/Tunes`]: macho(),
    [`${root}/Contents/Frameworks/Electron Framework.framework/Resources/Info.plist`]: plistXml({ CFBundleVersion: "30.0.1" }),
    [`${root}/Contents/Frameworks/Tunes Helper (Renderer).app/Contents/MacOS/Tunes Helper (Renderer)`]: macho(),
    [`${root}/Contents/Resources/app.asar`]: asar({ "package.json": JSON.stringify({ name: "tunes", version: "1.4.2" }) }),
  };
}

// A system app under SIP.
export function macNotesApp(root = "/System/Applications/Notes.app") {
  return {
    [`${root}/Contents/Info.plist`]: plistXml({ CFBundleName: "Notes", CFBundleIdentifier: "com.apple.Notes", CFBundleShortVersionString: "4.11", CFBundleExecutable: "Notes" }),
    [`${root}/Contents/MacOS/Notes`]: macho(),
  };
}

// A third-party native macOS app.
export function macNativeApp(root = "/Applications/Swifty.app") {
  return {
    [`${root}/Contents/Info.plist`]: plistXml({ CFBundleName: "Swifty", CFBundleIdentifier: "com.example.swifty", CFBundleShortVersionString: "2.0", CFBundleExecutable: "Swifty" }),
    [`${root}/Contents/MacOS/Swifty`]: macho({ cpu: 0x01000007 }),
  };
}

export const winNativeApp = (dir = "C:\\Program Files\\Widget") => ({ [`${dir}\\Widget.exe`]: pe() });

// A .NET Framework app: a managed PE with nothing else next to it, so only the
// CLR header can tell.
export const winDotnetApp = (dir = "C:\\Program Files\\Managed") => ({ [`${dir}\\Managed.exe`]: pe({ managed: true }) });

// A Windows Electron app (Squirrel-style layout).
export const winElectronApp = (dir = "C:\\Users\\tester\\AppData\\Local\\Chat\\app-2.0.0") => ({
  [`${dir}\\Chat.exe`]: pe(),
  [`${dir}\\resources\\app.asar`]: asar({ "package.json": JSON.stringify({ productName: "Chat", version: "2.0.0" }) }),
});

export const linuxElfApp = (dir = "/opt/widget") => ({ [`${dir}/widget`]: elf() });
