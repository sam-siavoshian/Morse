// Test helpers for the targets area: an in-memory host backed by a path→Buffer
// map, plus builders for binary headers (ELF / Mach-O / PE) and fixture app
// trees. Lets every platform's discovery and classification run on Linux CI
// without a real filesystem or process table.

import path from "node:path";
import { createHost } from "../../src/targets/index.js";

// ---- binary header builders ----------------------------------------------

// ELF64, little-endian, x86_64 (machine 0x3e) or arm64 (0xb7).
export function elf({ bits = 64, machine = 0x3e } = {}) {
  const b = Buffer.alloc(64);
  b[0] = 0x7f; b[1] = 0x45; b[2] = 0x4c; b[3] = 0x46;
  b[4] = bits === 64 ? 2 : 1; b[5] = 1; // class, little-endian
  b.writeUInt16LE(machine, 18);
  return b;
}

// Mach-O thin 64-bit, little-endian. cpu: arm64 (0x0100000c) or x86_64 (0x01000007).
export function macho({ cpu = 0x0100000c } = {}) {
  const b = Buffer.alloc(32);
  b.writeUInt32BE(0xcffaedfe, 0); // LE 64-bit magic as it appears in the file
  b.writeUInt32LE(cpu >>> 0, 4);
  return b;
}

// PE, x86_64. `managed` sets a non-zero CLI header (data directory 14) so the
// classifier sees a .NET assembly.
export function pe({ machine = 0x8664, managed = false } = {}) {
  const b = Buffer.alloc(0x400);
  b[0] = 0x4d; b[1] = 0x5a; // MZ
  const peOff = 0x80;
  b.writeUInt32LE(peOff, 0x3c);
  b[peOff] = 0x50; b[peOff + 1] = 0x45; // PE\0\0
  b.writeUInt16LE(machine, peOff + 4);
  b.writeUInt16LE(0x20b, peOff + 24); // PE32+ optional header magic
  if (managed) {
    const dirBase = peOff + 24 + 112;
    b.writeUInt32LE(0x2000, dirBase + 14 * 8); // COM descriptor RVA
  }
  return b;
}

// ---- in-memory host -------------------------------------------------------

// makeHost({ platform, files, procs, run, env })
//   files: { "<abs path>": Buffer|string }  (directories are inferred)
//   procs: array of { pid, ppid, exe, cmd } for listProcesses(), or a full
//          proc override object
//   run:   (file,args)=>string|null  for codesign / PowerShell / xdotool
export function makeHost({ platform = "linux", files = {}, procs = [], run, env } = {}) {
  const pp = platform === "win32" ? path.win32 : path.posix;
  const map = new Map();
  for (const [k, v] of Object.entries(files)) map.set(normalize(pp, k), Buffer.isBuffer(v) ? v : Buffer.from(String(v)));
  const dirs = new Set();
  for (const k of map.keys()) {
    let d = pp.dirname(k);
    while (d && d !== pp.dirname(d)) { dirs.add(d); d = pp.dirname(d); }
    dirs.add(pp.dirname(d));
  }

  const fs = {
    exists: p => { p = normalize(pp, p); return map.has(p) || dirs.has(p); },
    isDir: p => { p = normalize(pp, p); return dirs.has(p) && !map.has(p); },
    readdir: p => {
      p = normalize(pp, p);
      const names = new Set();
      for (const k of [...map.keys(), ...dirs]) {
        if (k !== p && pp.dirname(k) === p) names.add(pp.basename(k));
      }
      return [...names];
    },
    read: p => map.get(normalize(pp, p)) ?? null,
    readRange: (p, start, length) => { const b = map.get(normalize(pp, p)); return b ? b.subarray(start, start + length) : null; },
    realpath: p => p,
    size: p => map.get(normalize(pp, p))?.length ?? null,
  };

  const proc = Array.isArray(procs) ? {
    listProcesses: () => procs,
    activeWindowPid: () => procs[0]?.pid ?? null,
    exePath: (pid, row) => row?.exe || procs.find(p => p.pid === pid)?.exe || "",
    processOwner: () => (env?.USER || "tester"),
    windowInfo: () => null,
  } : procs;

  const user = (env && env.USER) || "tester";
  const host = createHost({ platform, env: { USER: user, USERNAME: user, ...(env || {}) }, fs, proc, run: run || (() => null) });
  // Deterministic identity for fixtures (the real os.userInfo() would win).
  host.currentUser = () => user;
  return host;
}

function normalize(pp, p) {
  return pp === path.win32 ? p.replace(/\//g, "\\") : p;
}

// ---- fixture app trees ----------------------------------------------------

// A macOS Electron bundle (Tunes-like).
export function macElectronBundle(root = "/Applications/Tunes.app") {
  const info = plistXml({ CFBundleName: "Tunes", CFBundleDisplayName: "Tunes", CFBundleIdentifier: "com.example.tunes", CFBundleShortVersionString: "1.4.2", CFBundleExecutable: "Tunes" });
  const elecInfo = plistXml({ CFBundleShortVersionString: "30.0.1", CFBundleVersion: "30.0.1" });
  return {
    [`${root}/Contents/Info.plist`]: info,
    [`${root}/Contents/MacOS/Tunes`]: macho(),
    [`${root}/Contents/Frameworks/Electron Framework.framework/Resources/Info.plist`]: elecInfo,
    [`${root}/Contents/Resources/app.asar`]: Buffer.from("fake-asar"),
  };
}

// A native macOS app, SIP-protected (system Notes-like), hardened runtime.
export function macNativeApp(root = "/System/Applications/Notes.app") {
  return {
    [`${root}/Contents/Info.plist`]: plistXml({ CFBundleName: "Notes", CFBundleIdentifier: "com.apple.Notes", CFBundleShortVersionString: "4.11", CFBundleExecutable: "Notes" }),
    [`${root}/Contents/MacOS/Notes`]: macho(),
  };
}

// A Mac Catalyst / Swift app (UIKit-derived, with Swift dylibs).
export function macCatalystApp(root = "/Applications/Swifty.app") {
  return {
    [`${root}/Contents/Info.plist`]: plistXml({ CFBundleName: "Swifty", CFBundleIdentifier: "com.example.swifty", CFBundleShortVersionString: "2.0", CFBundleExecutable: "Swifty", UIDeviceFamily: 1 }),
    [`${root}/Contents/MacOS/Swifty`]: macho(),
    [`${root}/Contents/Frameworks/libswiftCore.dylib`]: macho(),
  };
}

// A Windows native PE app.
export function winNativeApp(dir = "C:\\Program Files\\Widget") {
  return { [`${dir}\\Widget.exe`]: pe() };
}

// A Windows .NET app (managed PE + runtimeconfig).
export function winDotnetApp(dir = "C:\\Program Files\\Managed") {
  return {
    [`${dir}\\Managed.exe`]: pe({ managed: true }),
    [`${dir}\\Managed.runtimeconfig.json`]: JSON.stringify({ runtimeOptions: {} }),
  };
}

// A Linux ELF app.
export function linuxElfApp(dir = "/opt/widget") {
  return { [`${dir}/widget`]: elf() };
}

// ---- plist ----------------------------------------------------------------

export function plistXml(obj) {
  const body = Object.entries(obj).map(([k, v]) => {
    const val = typeof v === "boolean" ? `<${v}/>` : typeof v === "number" ? `<integer>${v}</integer>` : `<string>${v}</string>`;
    return `  <key>${k}</key>\n  ${val}`;
  }).join("\n");
  return `<?xml version="1.0"?>\n<plist version="1.0">\n<dict>\n${body}\n</dict>\n</plist>\n`;
}
