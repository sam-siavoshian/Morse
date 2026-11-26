// Service settings, persisted at ~/.morse/settings.json (0600). Hotkey, agent
// choice + model, backend mode, transcription provider, and the few UI flags
// the shell keeps. Reads tolerate a missing or corrupt file; writes are atomic.

import { promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";
import { paths } from "../shared/paths.js";

export const DEFAULTS = {
  hotkey: "",                 // "" = this platform's default (Ctrl+Shift+Space / ⌥Space on mac)
  agent: "auto",              // "auto" | "claude-code" | "codex" | "anthropic" | "openai"
  model: "auto",              // "auto" or a specific model id
  backendMode: "auto",        // "auto" | "docker" | "node" | "off"
  transcription: "auto",      // "auto" | "local" | "openai" | "off"
  startAtLogin: false,
  loginSet: false,
  reduceMotion: false,
};

function defaultHotkey() {
  return process.platform === "darwin" ? "Alt+Space" : "Ctrl+Shift+Space";
}

async function readRaw(file) {
  try { return JSON.parse(await fs.readFile(file, "utf8")); }
  catch { return {}; }
}

export function createSettings({ file = paths.settings } = {}) {
  let cache = null;

  async function load() {
    if (cache) return cache;
    const raw = await readRaw(file);
    cache = { ...DEFAULTS, ...raw };
    return cache;
  }

  // The effective hotkey: the stored one, or this platform's default.
  async function resolved() {
    const s = await load();
    return { ...s, effectiveHotkey: s.hotkey || defaultHotkey() };
  }

  async function set(patch) {
    const current = await load();
    const next = { ...current };
    for (const [k, v] of Object.entries(patch)) {
      if (!(k in DEFAULTS)) continue; // ignore unknown keys
      next[k] = v;
    }
    cache = next;
    await fs.mkdir(path.dirname(file), { recursive: true }).catch(() => {});
    const tmp = file + ".tmp-" + process.pid + "-" + Math.random().toString(36).slice(2);
    await fs.writeFile(tmp, JSON.stringify(next, null, 2), { mode: 0o600 });
    await fs.rename(tmp, file);
    if (process.platform !== "win32") await fs.chmod(file, 0o600).catch(() => {});
    return next;
  }

  return { load, resolved, set, defaultHotkey, get file() { return file; } };
}

export { defaultHotkey };
