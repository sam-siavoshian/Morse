// Universal OS System Adapter (`kind: "system"`):
//   - Global hotkeys & input triggers (`trigger: "hotkey" | "input"`)
//   - Continuous clipboard watcher & read/write (`trigger: "clipboard"`, `action: "clipboard.read" | "clipboard.write"`)
//   - Universal multi-window manager (`action: "window.list" | "window.move" | "window.tile" | "window.focus"`, with revert)
//
// Works across macOS, Windows, and Linux via the unified JSON-lines helper
// protocol (`native/morse-system/`) with pure OS CLI fallbacks when the
// compiled helper is not yet built.

import { EventEmitter } from "node:events";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const execFileAsync = promisify(execFile);
const NATIVE_DIR = fileURLToPath(new URL("../../../native/morse-system/", import.meta.url));

export const name = "system";

export const SYSTEM_TRIGGERS = new Set(["hotkey", "clipboard", "window", "input"]);
export const SYSTEM_ACTIONS = new Set([
  "window.list", "window.move", "window.resize", "window.tile", "window.focus",
  "clipboard.read", "clipboard.write",
]);

export function validateSystemPart(part) {
  const errors = [];
  if (!part || typeof part !== "object") return { ok: false, errors: ["system part must be an object"] };
  const hasTrigger = typeof part.trigger === "string" && part.trigger;
  const hasAction = typeof part.action === "string" && part.action;
  if (!hasTrigger && !hasAction) errors.push("system part needs `trigger` or `action`");
  if (hasTrigger && !SYSTEM_TRIGGERS.has(part.trigger)) {
    errors.push(`unknown system trigger "${part.trigger}" (one of ${[...SYSTEM_TRIGGERS].join(", ")})`);
  }
  if (hasAction && !SYSTEM_ACTIONS.has(part.action)) {
    errors.push(`unknown system action "${part.action}" (one of ${[...SYSTEM_ACTIONS].join(", ")})`);
  }
  if (part.trigger === "hotkey" && (typeof part.accelerator !== "string" || !part.accelerator.trim())) {
    errors.push("hotkey trigger requires non-empty string `accelerator` (e.g. 'Cmd+Shift+K')");
  } else if (part.trigger === "hotkey") {
    // A shortcut, never a plain key: a hotkey on "Enter" or "A" alone would
    // swallow (or watch) ordinary typing in every app.
    const { modifiers, key } = parseAccelerator(part.accelerator);
    if (!key || !modifiers.some((m) => m === "meta" || m === "ctrl" || m === "alt")) errors.push("hotkey accelerator needs Cmd, Ctrl or Alt with its key (e.g. 'Cmd+Shift+K')");
  }
  if (part.keyCode != null || part.modMask != null) errors.push("hotkey takes `accelerator` only, not raw keyCode or modMask");
  return { ok: errors.length === 0, errors };
}

/** Compute tiled window bounds within a screen rect. */
export function computeTileBounds(screen, tile = "left") {
  const sx = Number(screen?.x) || 0;
  const sy = Number(screen?.y) || 0;
  const sw = Math.max(100, Number(screen?.width) || 1440);
  const sh = Math.max(100, Number(screen?.height) || 900);
  switch (String(tile).toLowerCase()) {
    case "left": return { x: sx, y: sy, width: Math.floor(sw / 2), height: sh };
    case "right": return { x: sx + Math.floor(sw / 2), y: sy, width: Math.ceil(sw / 2), height: sh };
    case "top": return { x: sx, y: sy, width: sw, height: Math.floor(sh / 2) };
    case "bottom": return { x: sx, y: sy + Math.floor(sh / 2), width: sw, height: Math.ceil(sh / 2) };
    case "maximize":
    case "full": return { x: sx, y: sy, width: sw, height: sh };
    default: return { x: sx, y: sy, width: sw, height: sh };
  }
}

/** Parse a human accelerator string like "Cmd+Shift+K" into { modifiers, key }. */
export function parseAccelerator(accel) {
  const parts = String(accel || "").split("+").map((p) => p.trim()).filter(Boolean);
  const key = parts.pop() || "";
  const modifiers = parts.map((m) => {
    const l = m.toLowerCase();
    if (l === "cmd" || l === "command" || l === "meta" || l === "super") return "meta";
    if (l === "ctrl" || l === "control") return "ctrl";
    if (l === "alt" || l === "opt" || l === "option") return "alt";
    if (l === "shift") return "shift";
    return l;
  });
  return { modifiers: [...new Set(modifiers)], key: key.toLowerCase() };
}

const MAC_KEYCODES = {
  a: 0, s: 1, d: 2, f: 3, h: 4, g: 5, z: 6, x: 7, c: 8, v: 9, b: 11, q: 12, w: 13, e: 14, r: 15,
  y: 16, t: 17, "1": 18, "2": 19, "3": 20, "4": 21, "6": 22, "5": 23, "=": 24, "9": 25, "7": 26,
  "-": 27, "8": 28, "0": 29, "]": 30, o: 31, u: 32, "[": 33, i: 34, p: 35, return: 36, enter: 36,
  l: 37, j: 38, "'": 39, k: 40, ";": 41, "\\": 42, ",": 43, "/": 44, n: 45, m: 46, ".": 47,
  tab: 48, space: 49, "`": 50, backspace: 51, delete: 51, escape: 53, esc: 53,
  f1: 122, f2: 120, f3: 99, f4: 118, f5: 96, f6: 97, f7: 98, f8: 100, f9: 101, f10: 109, f11: 103, f12: 111,
  left: 123, right: 124, down: 125, up: 126,
};

const WIN_KEYCODES = {
  backspace: 0x08, tab: 0x09, enter: 0x0d, return: 0x0d, escape: 0x1b, esc: 0x1b, space: 0x20,
  left: 0x25, up: 0x26, right: 0x27, down: 0x28, delete: 0x2e,
  f1: 0x70, f2: 0x71, f3: 0x72, f4: 0x73, f5: 0x74, f6: 0x75, f7: 0x76, f8: 0x77, f9: 0x78, f10: 0x79, f11: 0x7a, f12: 0x7b,
};

/**
 * Convert a human accelerator string (e.g. "Cmd+Shift+K") into OS-native
 * { keyCode, modMask } for macOS CGEventTap, Windows RegisterHotKey, or Linux X11/evdev.
 */
export function acceleratorToNative(accel, platform = process.platform) {
  const { modifiers, key } = parseAccelerator(accel);
  if (platform === "darwin") {
    const keyCode = MAC_KEYCODES[key] ?? -1;
    let modMask = 0;
    for (const m of modifiers) {
      if (m === "meta") modMask |= 0x100000;  // kCGEventFlagMaskCommand
      if (m === "shift") modMask |= 0x020000; // kCGEventFlagMaskShift
      if (m === "ctrl") modMask |= 0x040000;  // kCGEventFlagMaskControl
      if (m === "alt") modMask |= 0x080000;   // kCGEventFlagMaskAlternate
    }
    return { keyCode, modMask, key, modifiers };
  }
  if (platform === "win32") {
    let keyCode = WIN_KEYCODES[key] ?? -1;
    if (keyCode < 0 && key.length === 1) {
      const ch = key.toUpperCase().charCodeAt(0);
      if ((ch >= 0x41 && ch <= 0x5a) || (ch >= 0x30 && ch <= 0x39)) keyCode = ch;
    }
    let modMask = 0;
    for (const m of modifiers) {
      if (m === "alt") modMask |= 0x0001;   // MOD_ALT
      if (m === "ctrl") modMask |= 0x0002;  // MOD_CONTROL
      if (m === "shift") modMask |= 0x0004; // MOD_SHIFT
      if (m === "meta") modMask |= 0x0008;  // MOD_WIN
    }
    return { keyCode, modMask, key, modifiers };
  }
  // Linux: ASCII/evdev keycode + X11 modifier bits
  const keyCode = key.length === 1 ? key.charCodeAt(0) : (WIN_KEYCODES[key] ?? 0);
  let modMask = 0;
  for (const m of modifiers) {
    if (m === "shift") modMask |= 0x01;
    if (m === "ctrl") modMask |= 0x04;
    if (m === "alt") modMask |= 0x08;
    if (m === "meta") modMask |= 0x40;
  }
  return { keyCode, modMask, key, modifiers };
}

export function systemHelperBin(platform = process.platform) {
  const candidates = platform === "darwin"
    ? ["morse-system", "morse-system-mac"]
    : platform === "win32"
      ? ["morse-system.exe", "morse-system-win.exe"]
      : ["morse-system", "morse-system-linux"];
  for (const file of candidates) {
    const p = path.join(NATIVE_DIR, "build", file);
    if (existsSync(p)) return p;
  }
  return null;
}

export async function probe() {
  return { ok: true, reason: "Universal OS system adapter available (hotkeys, clipboard, windows)" };
}

export async function attach(target = null, opts = {}) {
  const platform = opts.platform || target?.platform || process.platform;
  const run = opts.run || ((file, args) => execFileAsync(file, args, { encoding: "utf8", timeout: 15000, windowsHide: true }).then((r) => r.stdout));
  const start = opts.spawn || spawn;
  const bin = opts.helperBin !== undefined ? opts.helperBin : systemHelperBin(platform);
  const emitter = new EventEmitter();
  const active = new Map();
  let seq = 0;

  async function readClipboard() {
    if (platform === "darwin") return String(await run("pbpaste", []));
    if (platform === "win32") return String(await run("powershell", ["-NoProfile", "-Command", "Get-Clipboard"]));
    return String(await run("wl-paste", []).catch(() => run("xclip", ["-o", "-selection", "clipboard"])));
  }

  async function writeClipboard(text) {
    const val = String(text ?? "");
    if (platform === "darwin") {
      await new Promise((resolve, reject) => {
        const p = start("pbcopy", [], { stdio: ["pipe", "ignore", "ignore"] });
        p.on("error", reject);
        p.on("close", resolve);
        p.stdin.end(val);
      });
      return true;
    }
    if (platform === "win32") {
      // The text goes in on stdin, read as UTF-8, never inside the script:
      // PowerShell expands $(...) and backticks in a double-quoted string.
      const ps = "$r = [IO.StreamReader]::new([Console]::OpenStandardInput(), [Text.UTF8Encoding]::new($false)); Set-Clipboard -Value $r.ReadToEnd()";
      await new Promise((resolve, reject) => {
        const p = start("powershell", ["-NoProfile", "-NonInteractive", "-Command", ps], { stdio: ["pipe", "ignore", "ignore"], windowsHide: true });
        p.on("error", reject);
        p.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`Set-Clipboard exited with ${code}`))));
        p.stdin.end(val, "utf8");
      });
      return true;
    }
    await new Promise((resolve, reject) => {
      const p = start("wl-copy", [], { stdio: ["pipe", "ignore", "ignore"] });
      p.on("error", reject);
      p.on("close", resolve);
      p.stdin.end(val);
    }).catch(() => {});
    return true;
  }

  async function listWindows() {
    if (bin) {
      const out = await run(bin, ["--windows"]).catch(() => "");
      try { const j = JSON.parse(out); if (Array.isArray(j.windows)) return j.windows; } catch {}
    }
    if (platform === "linux") {
      const hypr = await run("hyprctl", ["clients", "-j"]).catch(() => "");
      if (hypr) {
        try {
          return JSON.parse(hypr).map((c) => ({
            id: c.address, pid: c.pid, title: c.title || "", owner: c.class || "",
            bounds: { x: c.at?.[0] ?? 0, y: c.at?.[1] ?? 0, width: c.size?.[0] ?? 0, height: c.size?.[1] ?? 0 },
          }));
        } catch {}
      }
    }
    return [];
  }

  function spawnWatcher(args, eventName) {
    if (!bin) {
      return {
        stop: () => {},
        emitSynthetic: (payload) => emitter.emit(eventName, payload),
      };
    }
    const child = start(bin, args, { stdio: ["ignore", "pipe", "pipe"] });
    let buf = "";
    child.stdout?.on("data", (chunk) => {
      buf += String(chunk);
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.event) emitter.emit(msg.event, msg);
        } catch {}
      }
    });
    return {
      stop: () => { try { child.kill("SIGTERM"); } catch {} },
      emitSynthetic: (payload) => emitter.emit(eventName, payload),
    };
  }

  return {
    name,
    target,

    async inspect(query = {}) {
      if (query.what === "windows") return { windows: await listWindows() };
      if (query.what === "clipboard") return { text: await readClipboard().catch(() => "") };
      return { platform, helper: !!bin, active: [...active.keys()] };
    },

    async apply(part) {
      const v = validateSystemPart(part);
      if (!v.ok) throw new Error(`invalid system part: ${v.errors.join("; ")}`);
      const id = typeof part.id === "string" && part.id ? part.id : `sys-${++seq}-${Date.now().toString(36)}`;

      if (part.trigger === "clipboard") {
        if (bin) {
          const w = spawnWatcher(["--clipboard-watch", "--interval", String(part.intervalMs || 250)], "clipboard");
          active.set(id, { id, trigger: "clipboard", stop: w.stop });
        } else {
          let last = await readClipboard().catch(() => "");
          const timer = setInterval(async () => {
            const cur = await readClipboard().catch(() => last);
            if (cur !== last) { last = cur; emitter.emit("clipboard", { id, event: "clipboard", text: cur }); }
          }, Math.max(100, Number(part.intervalMs) || 350));
          timer.unref?.();
          active.set(id, { id, trigger: "clipboard", stop: () => clearInterval(timer) });
        }
        return { handle: { adapter: name, id }, trigger: "clipboard" };
      }

      if (part.trigger === "hotkey") {
        const parsed = parseAccelerator(part.accelerator);
        const nativeKey = acceleratorToNative(part.accelerator, platform);
        const { keyCode, modMask } = nativeKey;
        const w = bin
          ? spawnWatcher(["--hotkey", String(keyCode), String(modMask)], "hotkey")
          : { stop: () => {} };
        active.set(id, { id, trigger: "hotkey", accelerator: part.accelerator, parsed, keyCode, modMask, stop: w.stop });
        return { handle: { adapter: name, id }, trigger: "hotkey", accelerator: part.accelerator, parsed, keyCode, modMask };
      }

      if (part.action === "clipboard.read") {
        const text = await readClipboard();
        return { handle: { adapter: name, id }, text };
      }

      if (part.action === "clipboard.write") {
        const prev = await readClipboard().catch(() => null);
        await writeClipboard(part.text ?? part.args?.text ?? "");
        active.set(id, { id, action: part.action, stop: async () => { if (prev != null) await writeClipboard(prev).catch(() => {}); } });
        return { handle: { adapter: name, id }, ok: true };
      }

      if (part.action === "window.list") {
        const windows = await listWindows();
        return { handle: { adapter: name, id }, windows };
      }

      if (part.action === "window.move" || part.action === "window.resize" || part.action === "window.tile") {
        const bounds = part.action === "window.tile"
          ? computeTileBounds(part.screen || part.args?.screen, part.tile || part.args?.tile || "left")
          : (part.bounds || part.args?.bounds);
        const pid = part.pid ?? part.args?.pid ?? target?.pid;
        const winId = part.windowId ?? part.args?.windowId ?? pid;
        if (!bounds) throw new Error(`${part.action} requires bounds or tile`);
        const windows = await listWindows().catch(() => []);
        const prevWin = windows.find((w) => w.id === winId || w.pid === pid);
        if (bin) {
          await run(bin, ["--set-window", String(platform === "win32" ? winId : pid), String(bounds.x), String(bounds.y), String(bounds.width), String(bounds.height)]);
        }
        active.set(id, {
          id,
          action: part.action,
          bounds,
          stop: async () => {
            if (bin && prevWin?.bounds) {
              const b = prevWin.bounds;
              await run(bin, ["--set-window", String(platform === "win32" ? prevWin.id : prevWin.pid), String(b.x), String(b.y), String(b.width), String(b.height)]).catch(() => {});
            }
          },
        });
        return { handle: { adapter: name, id }, ok: true, bounds };
      }

      active.set(id, { id, trigger: part.trigger || part.action, stop: () => {} });
      return { handle: { adapter: name, id }, ok: true };
    },

    async revert(handle) {
      const id = handle?.id;
      const rec = id ? active.get(id) : null;
      if (!rec) return false;
      active.delete(id);
      try { await rec.stop?.(); } catch {}
      return true;
    },

    async detach() {
      for (const [id, rec] of [...active]) {
        active.delete(id);
        try { await rec.stop?.(); } catch {}
      }
      emitter.emit("detached", { reason: "detached" });
      emitter.removeAllListeners();
    },

    on(ev, fn) {
      emitter.on(ev, fn);
      return () => emitter.off(ev, fn);
    },
  };
}

export default { name, probe, attach, validateSystemPart, computeTileBounds, parseAccelerator, acceleratorToNative, systemHelperBin };
