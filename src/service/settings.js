// Service settings, persisted at ~/.morse/settings.json (0600): the hotkey, the
// model (the overlay's model menu), where the Morse Backend runs, voice transcription, start
// at login, whether Morse shares usage and crash reports (src/telemetry), the
// Morse window's reduce motion and first-run welcome, whether the agent
// works on autopilot (src/service/sessions.js autopilot), and whether the
// changes the person made to Morse itself are on. Reads tolerate a
// missing or corrupt file; writes are validated and atomic.

import { promises as fs } from "node:fs";
import path from "node:path";
import { paths } from "../shared/paths.js";
import { RpcError, RPC } from "./errors.js";

export const DEFAULTS = {
  hotkey: "",              // "" = this platform's default
  model: "auto",
  backendMode: "auto",
  transcription: "auto",
  startAtLogin: false,
  telemetry: true,         // "Share usage and crash reports": on by default; off sends nothing
  reduceMotion: false,     // the Settings window's "Reduce motion"
  loginSet: false,         // the Morse window's first-run welcome is done
  autonomy: "auto",        // "auto": Morse's agent acts without asking (autopilot); "ask": a card for each command, file and permission
  selfChanges: true,       // "Changes to Morse" in Morse's menu: off puts Morse back as shipped
};

// What each key accepts. An invalid value is refused, not stored.
const MODIFIERS = new Set(["Ctrl", "Alt", "Shift", "Meta"]);
const KEY = /^(Space|Enter|Tab|Escape|Backspace|F([1-9]|1[0-9]|2[0-4])|Key[A-Z]|Digit[0-9]|[A-Z0-9]|Backquote|Minus|Equal|Comma|Period|Slash|Semicolon|Quote|BracketLeft|BracketRight|Backslash)$/;
export function validHotkey(s) {
  if (s === "") return true;
  if (typeof s !== "string" || s.length > 64) return false;
  const parts = s.split("+");
  const key = parts.pop();
  if (!KEY.test(key) || !parts.length) return false;              // a shortcut needs a modifier
  if (new Set(parts).size !== parts.length) return false;
  return parts.every((p) => MODIFIERS.has(p));
}
const RULES = {
  hotkey: (v) => validHotkey(v),
  model: (v) => typeof v === "string" && /^[A-Za-z0-9._:\-\[\]]{1,80}$/.test(v),
  backendMode: (v) => ["auto", "docker", "node", "off"].includes(v),
  transcription: (v) => ["auto", "local", "openai", "off"].includes(v),
  startAtLogin: (v) => typeof v === "boolean",
  telemetry: (v) => typeof v === "boolean",
  reduceMotion: (v) => typeof v === "boolean",
  loginSet: (v) => typeof v === "boolean",
  autonomy: (v) => v === "auto" || v === "ask",
  selfChanges: (v) => typeof v === "boolean",
};

export function defaultHotkey(platform = process.platform) {
  return platform === "darwin" ? "Alt+Space" : "Ctrl+Shift+Space";
}

async function readRaw(file) {
  try {
    const raw = JSON.parse(await fs.readFile(file, "utf8"));
    return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  } catch { return {}; }
}

export function createSettings({ file = paths.settings } = {}) {
  let cache = null;
  let writing = Promise.resolve();

  async function load() {
    if (cache) return cache;
    const raw = await readRaw(file);
    // A hand-edited file with a bad value falls back to the default for that key.
    // A key Morse no longer has (the old `agent` choice) is dropped, and goes
    // from the file at the next write.
    const clean = {};
    for (const k of Object.keys(DEFAULTS)) if (k in raw && RULES[k](raw[k])) clean[k] = raw[k];
    cache = { ...DEFAULTS, ...clean };
    return cache;
  }

  async function resolved() {
    const s = await load();
    return { ...s, effectiveHotkey: s.hotkey || defaultHotkey() };
  }

  // patch: { key: value }. Unknown keys and invalid values are refused with
  // the reason; nothing is written unless every key is valid.
  async function set(patch) {
    if (!patch || typeof patch !== "object" || Array.isArray(patch)) throw new RpcError("settings.set takes an object", RPC.invalidParams);
    const current = await load();
    const next = { ...current };
    for (let [k, v] of Object.entries(patch)) {
      if (!(k in DEFAULTS)) throw new RpcError(`Unknown setting: ${k}`, RPC.invalidParams);
      if (!RULES[k](v)) throw new RpcError(`Invalid value for ${k}: ${JSON.stringify(v)}`, RPC.invalidParams);
      next[k] = v;
    }
    // Serialise writes so two quick changes can't interleave renames.
    const run = writing.then(async () => {
      await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
      await fs.writeFile(tmp, JSON.stringify(next, null, 2), { mode: 0o600 });
      await fs.rename(tmp, file);
    });
    writing = run.catch(() => {});
    await run;
    cache = next;
    return resolved();
  }

  return { load, resolved, set, get file() { return file; } };
}
