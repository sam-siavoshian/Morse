// Which adapter can plausibly work on a target, and the reason when not: the
// `capabilities` field of a TargetContext,
//
//   { web:{ok,reason}, native:{ok,reason}, ui:{ok,reason}, os:{ok,reason}, audio:{ok,reason} }
//
// These are static verdicts from what classification and the dossier surface map
// saw. Each adapter's own probe() decides at attach time.

import { summarizeSurfaces } from "../rea/surfaces.js";

const WEB_KINDS = new Set(["electron", "cef", "browser"]);

// owner: null for an app that isn't running (find() by path), else
// { uid, isCurrentUser } where isCurrentUser may be null (unknown).
export function computeCapabilities({ kind, format, signing, platform, surfaces } = {}) {
  const base = {
    web: webCap(kind, surfaces),
    native: nativeCap({ kind, format, signing, platform }),
    ui: uiCap(platform),
    os: osCap(platform, surfaces),
    audio: audioCap(platform, surfaces),
  };
  return Array.isArray(surfaces) ? summarizeCapabilities(base, surfaces) : base;
}

/** Combine base capabilities with a dossier's surface map. An empty inside list
 *  never turns the outside surfaces off. */
export function summarizeCapabilities(caps = {}, surfaces = []) {
  const list = Array.isArray(surfaces) ? surfaces : [];
  const inside = [...new Set(list.filter((s) => s?.reach === "inside").map((s) => s.kind))];
  const outside = [...new Set(list.filter((s) => s?.reach === "outside").map((s) => s.kind))];
  const summary = summarizeSurfaces(list);
  return {
    ...caps,
    ...(list.some((s) => s?.kind === "webview") && caps.web && !caps.web.ok
      ? { web: { ok: true, reason: "system WebView surface found: JS and CSS run through the view's script API" } }
      : {}),
    os: caps.os || osCap(undefined, list),
    audio: caps.audio || audioCap(undefined, list),
    surfaces: { inside, outside, ...(summary ? { summary } : {}) },
  };
}

function webCap(kind, surfaces) {
  if (WEB_KINDS.has(kind)) return { ok: true, reason: "Chromium-family renderer: JS and CSS can go into its pages" };
  if (kind === "webview" || kind === "tauri") {
    return { ok: true, reason: "system WebView: JS and CSS run through the view's own script API or remote debugging" };
  }
  if (Array.isArray(surfaces) && surfaces.some((s) => s?.kind === "webview")) {
    return { ok: true, reason: "embedded system WebView: JS and CSS run through the view's own script API" };
  }
  return { ok: false, reason: `no Chromium renderer (kind: ${kind || "unknown"})` };
}

function nativeCap({ kind, format, signing, platform }) {
  if (!format) return { ok: false, reason: "not a Mach-O, PE or ELF binary" };
  if (platform === "darwin" && signing) {
    if (signing.hardened === true && signing.getTaskAllow !== true) {
      return {
        ok: true,
        reason: signing.sip
          ? "a system app macOS protects (hardened runtime, in a SIP location): no program gets in; change it from outside (ui, os, audio, a Morse page)"
          : "hardened runtime without get-task-allow: macOS refuses attach as installed, so Morse reopens it as a copy it signs itself (asked first)",
      };
    }
    if (signing.hardened == null) {
      return { ok: true, reason: "couldn't read the code signature; attach is confirmed when it's tried" };
    }
  }
  return {
    ok: true,
    reason: WEB_KINDS.has(kind)
      ? "Frida can hook the native layer beneath the renderer"
      : "Frida can hook, observe and replace functions in this process",
  };
}

function uiCap(platform) {
  const tool = platform === "darwin" ? "macOS Accessibility" : platform === "win32" ? "UI Automation" : "AT-SPI";
  return { ok: true, reason: `${tool} and a Morse overlay work on any app` };
}

function osCap(platform, surfaces) {
  const outside = Array.isArray(surfaces) ? [...new Set(surfaces.filter((s) => s?.reach === "outside").map((s) => s.kind))] : [];
  const label = platform === "darwin"
    ? "Apple Events, document import, virtual MIDI/mic and accessibility"
    : platform === "win32"
      ? "COM automation, document import, virtual MIDI/mic and UI Automation"
      : "document import, virtual MIDI/mic and AT-SPI";
  return {
    ok: true,
    reason: outside.length ? `outside surfaces ready (${outside.join(", ")})` : `${label} work without entering the process`,
  };
}

function audioCap(platform, surfaces) {
  const hasSurface = Array.isArray(surfaces) && surfaces.some((s) => s?.kind === "audio-out" || s?.kind === "audio-in");
  const pathName = platform === "darwin"
    ? "CoreAudio render hook or muted process tap replay, plus virtual mic"
    : platform === "win32"
      ? "WASAPI render hook or loopback replay, plus virtual mic"
      : "PipeWire/PulseAudio filter or render hook, plus virtual mic";
  return {
    ok: true,
    reason: hasSurface ? `audio surface detected: ${pathName}` : pathName,
  };
}
