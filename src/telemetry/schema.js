// What Morse may send, and nothing else. Morse runs inside other people's apps,
// so a usage report carries coarse facts only: which kind of app, a hash of
// its id, which runner and model, counts, money, time, an outcome and an
// error category. Never the request, the page, app code, screenshots, file
// paths, window titles, app data or secrets.
//
//   EVENTS            event name -> the properties it may carry
//   COMMON            properties every event carries (added by src/telemetry)
//   sanitize(event, props) -> props with only allowed keys and plain values,
//                     or null for an event that isn't on the list
//
// A property that isn't listed here is dropped before the SDK sees it, and
// tests/telemetry/allowlist.test.js fails if anything else reaches the wire.

import crypto from "node:crypto";
import { modelById } from "../agent/models.js";
import { PACKS, PLANS } from "../billing/plans.js";
import { KINDS as REQUEST_KINDS, LENGTHS } from "./request-kind.js";

// surface: "app" for everything the desktop app sends; the website's events
// say "website" (site/assets/analytics.js), so the two never mix in a chart.
// platform: the OS by name (Mac, Windows, Linux). plan: signed_out, free, or a
// plan's key. $session_id ties an event to the recording it happened in.
export const COMMON = ["surface", "source", "morse_version", "app_version", "platform", "os", "os_version", "arch", "install_id", "signed_in", "plan", "$session_id"];
export const PLATFORMS = { darwin: "Mac", win32: "Windows", linux: "Linux" };
export const PLAN_FACTS = ["signed_out", "free", ...PLANS.map((p) => p.key)];

const APP = ["app_kind", "app_hash"];
const COST = ["input_tokens", "cached_tokens", "output_tokens", "credits", "cost_usd", "revenue_usd", "margin_usd", "billed"];

export const EVENTS = {
  app_installed: ["already_installed"],      // already_installed: Morse was here before it could report (an update, not a new person)
  app_opened: ["at_login"],
  app_updated: [],
  window_opened: ["page"],                    // the Morse window
  signed_in: ["method"],
  signed_out: [],
  checkout_opened: ["kind", "offer", "price_usd"],
  plan_page_opened: [],                       // Stripe's page for the plan (change, cancel)
  payment_received: ["kind", "offer", "amount_usd", "credits", "first_payment"],
  payment_refunded: ["kind", "offer", "amount_usd", "credits"],
  overlay_opened: [...APP, "ok", "resumed", "web_ok", "native_ok", "ui_ok", "saved_changes", "error_category"],
  request_sent: [...APP, "runner", "model", "turn", "attachments", "has_preview", "request_kind", "request_length"],
  run_finished: [...APP, "outcome", "runner", "model", ...COST, "duration_ms", "steps", "tool_calls", "turn", "error_category", "request_kind"],
  change_kept: [...APP, "runner", "model", "web_parts", "native_parts", "ui_parts", "backend_parts", "request_kind"],
  change_undone: [...APP, "runner", "model"],
  feature_removed: [...APP, "scope", "backend_features_removed"],
  model_picked: ["model"],
  credits_ran_out: [...APP, "runner", "model"],
  settings_changed: ["setting", "value"],
  key_saved: ["created", "known_service"], // never a key's name or value
  accessibility_asked: ["from", "ok"],       // macOS's Accessibility: where Morse asked, and whether it got turned on
  // A crash or an error report. $exception_list is built by scrub.js from a
  // scrubbed message and stack, never passed through from a caller.
  $exception: ["$exception_list", "$exception_level", "$exception_fingerprint", "handled", "crash_kind", "process_type", "reason", "exit_code", "error_category"],
};

// The few settings whose value is sent with settings_changed; for every other
// setting only its name goes.
export const VALUE_SETTINGS = new Set(["model", "telemetry"]);

// Values with a fixed vocabulary. Anything else becomes "other".
export const ENUMS = {
  source: ["service", "shell"],
  app_kind: ["electron", "cef", "browser", "tauri", "dotnet", "java", "qt", "native", "morse", "unknown"],
  outcome: ["kept", "undone", "failed", "cancelled", "no_change", "revised", "abandoned"],
  runner: ["openai"],
  scope: ["change", "server_feature"],
  from: ["overlay", "window"],
  request_kind: REQUEST_KINDS,
  request_length: LENGTHS,
  page: ["welcome", "features", "keys", "account", "settings", "panel"],
  method: ["email", "google", "github"],
  kind: ["plan", "pack"],
  offer: [...PLANS, ...PACKS].map((o) => o.key),
  setting: ["hotkey", "model", "backendMode", "transcription", "startAtLogin", "telemetry", "loginSet"],
  crash_kind: ["uncaught_exception", "unhandled_rejection", "render_process_gone", "reported"],
  process_type: ["service", "main", "renderer"],
  reason: ["abnormal-exit", "killed", "crashed", "oom", "launch-failed", "integrity-failure", "memory-eviction"],
  error_category: ["out_of_credits", "cancelled", "signed_out", "agent_error", "model_service", "step_limit", "app_unreachable", "permission", "timeout", "stopped_early", "invalid_request", "busy", "crash", "other"],
  $exception_level: ["error", "fatal", "warning"],
};

// A model name as a usage fact: Morse's own ids as they are, another GPT or
// GLM name, "auto"; anything else is "other".
export function modelFact(m) {
  if (m == null || m === "" || m === "auto") return "auto";
  const s = String(m);
  if (modelById(s)) return s;
  return /^(gpt|glm)[A-Za-z0-9.\-:[\]]{0,58}$/i.test(s) ? s : "other";
}

const KINDS = new Set(ENUMS.app_kind);
export const appKind = (target) => (KINDS.has(target?.kind) ? target.kind : target?.kind ? "native" : "unknown");

// The app's id, hashed with a fixed Morse key: the same app gives the same
// hash on every computer (so failure rates by app can be counted), and the id
// itself (a bundle id, or a hash of the executable's path) never leaves.
export function appHash(target) {
  const id = target?.id || target?.match?.id;
  if (!id) return undefined;
  return crypto.createHmac("sha256", "morse-app-id-v1").update(String(id)).digest("hex").slice(0, 16);
}

export const appFacts = (target) => ({ app_kind: appKind(target), app_hash: appHash(target) });

const isPlain = (v) => (typeof v === "number" && Number.isFinite(v)) || typeof v === "boolean";

// Only allowed keys; numbers, booleans and short vocabulary strings. A string
// outside its vocabulary is "other"; a free string is never sent, except the
// model and app hash, which have their own shapes.
export function sanitize(event, props = {}) {
  const allowed = EVENTS[event];
  if (!allowed) return null;
  const out = {};
  for (const k of allowed) {
    if (!(k in props)) continue;
    const v = props[k];
    if (v === undefined || v === null) continue;
    if (k === "$exception_list") { if (Array.isArray(v)) out[k] = v; continue; }
    if (k === "$exception_fingerprint") { if (typeof v === "string" && /^[0-9a-f]{8,64}$/.test(v)) out[k] = v; continue; }
    if (k === "app_hash") { if (typeof v === "string" && /^[0-9a-f]{16}$/.test(v)) out[k] = v; continue; }
    if (k === "model") { out[k] = modelFact(v); continue; }
    if (k === "value") {
      // settings_changed: the value of the model and the switch only.
      if (!VALUE_SETTINGS.has(props.setting)) continue;
      out[k] = props.setting === "model" ? modelFact(v) : typeof v === "boolean" ? v : "other";
      continue;
    }
    if (ENUMS[k]) { out[k] = ENUMS[k].includes(v) ? v : "other"; continue; }
    if (isPlain(v)) out[k] = v;
  }
  return out;
}
