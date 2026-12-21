// Mod format v2 (ARCHITECTURE.md): schema + validation.
//
//   { morse: 2, id, title, request, createdAt,
//     match: { id, name, kind, versions? },
//     parts: [
//       { kind:"web",     css?, js?, where? },        // where: informational only (which page/view), not enforced
//       { kind:"native",  target:{ kind:"export"|"signature"|"offset", … },
//                         action:{ kind:"observe"|"replace"|"advanced", … } },
//       { kind:"ui",      overlay?, automation? },
//       { kind:"backend", feature:"<feature id>" },
//       { kind:"self",    surface:"style"|"panel"|"command"|"tray", … }  // Morse itself only (src/adapters/self)
//     ],
//     active }
//
// A mod is data — the unit people read, edit, turn off and share. Validation is
// the gate that keeps a malformed mod from reaching an adapter; it rejects the
// shapes an adapter can't act on and leaves the rest to the adapter's own
// part validators (native/schema.js, ui/overlay.js).

import { randomBytes } from "node:crypto";
import { validateNativePart } from "../adapters/native/schema.js";
import { validateOverlayPart } from "../adapters/ui/overlay.js";
import { validateOsPart } from "../adapters/os/schema.js";
import { validateAudioPart } from "../audio/filter.js";
import { validateSystemPart } from "../adapters/system/index.js";
import { validatePtyPart } from "../adapters/pty/index.js";
import { validateNetworkPart } from "../adapters/network/index.js";
import { validateVideoPart } from "../adapters/video/index.js";
import { validateGpuPart } from "../adapters/gpu/index.js";
import { validateSelfPart, selfModErrors } from "../adapters/self/index.js";
import { SELF_ID } from "../targets/self.js";

// Ids become file names in the store; keep them to a safe alphabet.
export const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
import { ACTION_KINDS as UI_ACTIONS } from "../adapters/ui/ax.js";

export const MOD_VERSION = 2;
export const SYSTEM_SCOPE_KINDS = new Set(["system", "os", "pty", "network"]);
export const PART_KINDS = ["web", "native", "ui", "backend", "os", "audio", "system", "pty", "network", "video", "gpu", "self"];

// The runtime "program" capability a web part may declare to let a SAVED
// feature's own code act on the program's tabs through Morse at runtime
// (src/adapters/web/program-bridge.js). Kept in sync with PROGRAM_ACTIONS
// there: a short, auditable allowlist. tabs.list gives only id/title/url/
// windowId of the program's own pages — never page content, cookies, passwords
// or other sites' data — and a feature may close only tabs it opened.
export const PROGRAM_ACTIONS = ["tabs.list", "tabs.open", "tabs.close", "tabs.focus"];

export function newId() {
  return "mod_" + randomBytes(6).toString("hex");
}

// Where the person finds what a mod added, so Morse can take them to it
// (src/service/find.js): `say`, plain words the overlay shows ("In the chat's
// top bar, next to the info button"); `selector`, for a web part, the CSS
// selector of the element it added; `steps`, for one that isn't on the page
// the app opens on, the way there, in order: { go } opens another page of the
// same app (a path or an address on the same site), { click } clicks an
// element (a tab, a menu button) by its CSS selector. Kept short; anything
// else is dropped.
export const FIND_SAY_MAX = 160;
export const FIND_SELECTOR_MAX = 300;
export const FIND_GO_MAX = 500;
export const FIND_STEPS_MAX = 4;
const findLine = (v, max) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, max) : "");
function findStep(x) {
  if (!x || typeof x !== "object" || Array.isArray(x)) return null;
  const keys = Object.keys(x).filter((k) => k === "go" || k === "click");
  if (keys.length !== 1) return null;
  const v = findLine(x[keys[0]], keys[0] === "go" ? FIND_GO_MAX : FIND_SELECTOR_MAX);
  return v ? { [keys[0]]: v } : null;
}
export function normalizeFind(f) {
  if (!f || typeof f !== "object") return undefined;
  const say = findLine(f.say, FIND_SAY_MAX);
  const selector = findLine(f.selector, FIND_SELECTOR_MAX);
  // The way there leads to the element: without a selector it has nothing to show.
  const steps = selector && Array.isArray(f.steps) ? f.steps.map(findStep).filter(Boolean).slice(0, FIND_STEPS_MAX) : [];
  if (!say && !selector) return undefined;
  return { ...(say && { say }), ...(selector && { selector }), ...(steps.length && { steps }) };
}

export function createMod({ id, title, request, match, targets, scope, routes, parts, active, createdAt, find } = {}) {
  const out = {
    morse: MOD_VERSION,
    id: id || newId(),
    title: title || (request ? String(request).slice(0, 48) : "Untitled mod"),
    request: request || "",
    createdAt: createdAt || new Date().toISOString(),
    match: normalizeMatch(match),
    parts: Array.isArray(parts) ? parts : [],
    active: active !== false,
  };
  if (scope === "system" || scope === "app") out.scope = scope;
  if (Array.isArray(targets) && targets.length) out.targets = targets.map(normalizeTargetEntry);
  if (Array.isArray(routes) && routes.length) out.routes = routes;
  const where = normalizeFind(find);
  if (where) out.find = where;
  return out;
}

export function normalizeTargetEntry(t) {
  const base = normalizeMatch(t);
  if (t && typeof t.key === "string" && t.key.trim()) base.key = t.key.trim();
  return base;
}

export function normalizeMatch(m) {
  m = m && typeof m === "object" ? m : {};
  const out = {};
  if (m.id) out.id = String(m.id);
  if (m.name) out.name = String(m.name);
  if (m.kind) out.kind = String(m.kind);
  if (Array.isArray(m.versions) && m.versions.length) out.versions = m.versions.map(String);
  return out;
}

// { ok, errors:[string], partErrors:[{index, errors}] }.
export function validateMod(mod) {
  const errors = [];
  const partErrors = [];
  const bad = m => errors.push(m);

  if (!mod || typeof mod !== "object") return { ok: false, errors: ["mod is not an object"], partErrors };
  if (mod.morse !== MOD_VERSION) bad(`unknown mod version ${mod.morse} (expected ${MOD_VERSION})`);
  if (typeof mod.id !== "string" || !ID_PATTERN.test(mod.id)) bad("mod needs an id of letters, digits, '.', '_' or '-' (at most 64)");
  if (mod.match != null && typeof mod.match !== "object") bad("mod.match must be an object");
  if (mod.scope != null && mod.scope !== "app" && mod.scope !== "system") bad('mod.scope must be "app" or "system"');
  // A system mod runs with no app, against Morse itself: only parts made for
  // that (OS hotkeys and clipboard, OS surfaces, terminals, the network proxy).
  if (mod.scope === "system" && Array.isArray(mod.parts)) {
    for (const [i, p] of mod.parts.entries()) if (!SYSTEM_SCOPE_KINDS.has(p?.kind)) bad(`mod.parts[${i}]: a system-wide mod can only have ${[...SYSTEM_SCOPE_KINDS].join(", ")} parts`);
  }
  // Self parts change Morse itself: only in a change made for Morse, alone.
  if (Array.isArray(mod.parts) && mod.parts.some((p) => p?.kind === "self")) {
    if (mod.match?.id !== SELF_ID) bad("self parts change Morse itself: only a change made for Morse can have them");
    if (mod.scope === "system") bad("a change to Morse isn't a system-wide mod");
    if (mod.targets != null) bad("a change to Morse works in Morse alone (no mod.targets)");
    for (const e of selfModErrors(mod.parts)) bad(e);
  }
  if (mod.targets != null) {
    if (!Array.isArray(mod.targets) || !mod.targets.length) bad("mod.targets must be a non-empty array");
    else mod.targets.forEach((t, i) => {
      if (!t || typeof t !== "object" || (!t.id && !t.name)) bad(`mod.targets[${i}] needs id or name`);
    });
  }
  if (mod.routes != null) {
    if (!Array.isArray(mod.routes)) bad("mod.routes must be an array");
    else if (mod.routes.length > 32) bad("mod.routes: at most 32");
    else mod.routes.forEach((r, i) => {
      if (!r || typeof r !== "object" || typeof r.from !== "string" || typeof r.to !== "string") {
        bad(`mod.routes[${i}] needs string from and to`);
        return;
      }
      // A part a route applies is checked like any part, and is of the kind
      // its destination runs: the card the person saw is for what really runs.
      // An os destination's `act` runs its action as an os part: checked as one.
      if (r.action != null && routeAdapter(r.to) === "os") {
        const v = r.action && typeof r.action === "object" ? validatePart({ ...r.action, kind: "os" }) : { ok: false, errors: ["must be an object"] };
        if (!v.ok) bad(`mod.routes[${i}].action: ${v.errors.join(", ")}`);
      }
      if (r.part != null) {
        const dest = routeAdapter(r.to);
        if (!r.part || typeof r.part !== "object" || r.part.kind !== dest) bad(`mod.routes[${i}].part must be a "${dest}" part, like where it goes (${r.to})`);
        else {
          const v = validatePart(r.part);
          if (!v.ok) bad(`mod.routes[${i}].part: ${v.errors.join(", ")}`);
        }
      }
    });
  }
  if (mod.find != null) {
    const f = mod.find;
    if (!f || typeof f !== "object" || Array.isArray(f)) bad("mod.find must be an object");
    else {
      if (f.say != null && (typeof f.say !== "string" || f.say.length > FIND_SAY_MAX)) bad(`mod.find.say must be a string of at most ${FIND_SAY_MAX} characters`);
      if (f.selector != null && (typeof f.selector !== "string" || f.selector.length > FIND_SELECTOR_MAX)) bad(`mod.find.selector must be a string of at most ${FIND_SELECTOR_MAX} characters`);
      if (f.steps != null) {
        const ok = Array.isArray(f.steps) && f.steps.length <= FIND_STEPS_MAX && f.steps.every((x) => {
          if (!x || typeof x !== "object" || Array.isArray(x)) return false;
          const keys = Object.keys(x);
          if (keys.length !== 1) return false;
          if (keys[0] === "go") return typeof x.go === "string" && x.go.length > 0 && x.go.length <= FIND_GO_MAX;
          if (keys[0] === "click") return typeof x.click === "string" && x.click.length > 0 && x.click.length <= FIND_SELECTOR_MAX;
          return false;
        });
        if (!ok) bad(`mod.find.steps must be at most ${FIND_STEPS_MAX} steps, each { go } or { click }`);
      }
    }
  }
  if (!Array.isArray(mod.parts)) bad("mod.parts must be an array");
  else if (mod.parts.length === 0) bad("mod has no parts");
  else mod.parts.forEach((p, i) => {
    const v = validatePart(p);
    if (!v.ok) partErrors.push({ index: i, errors: v.errors });
  });

  return { ok: errors.length === 0 && partErrors.length === 0, errors, partErrors };
}

/** The adapter a route's `to` names: "adapter:op" or "targetKey:adapter:op". */
export function routeAdapter(to) {
  const p = String(to || "").split(":");
  return p.length >= 3 ? p[1] : p[0];
}

// Validate one part by kind, delegating to the adapter validators where they
// exist. Returns { ok, errors, adapter }.
export function validatePart(part) {
  if (!part || typeof part !== "object") return { ok: false, errors: ["part is not an object"] };
  if (!PART_KINDS.includes(part.kind)) return { ok: false, errors: [`part.kind must be one of ${PART_KINDS.join(", ")}`] };

  if (part.kind === "web") {
    const errors = [];
    const hasNet = Array.isArray(part.network) && part.network.length > 0;
    if (!part.css && !part.js && !hasNet) errors.push("web part needs css, js and/or network");
    if (part.css != null && typeof part.css !== "string") errors.push("web part css must be a string");
    if (part.js != null && typeof part.js !== "string") errors.push("web part js must be a string");
    if (part.network != null && (!Array.isArray(part.network) || !part.network.every(r => r && typeof r === "object"))) {
      errors.push("web part network must be an array of interception rules");
    }
    if (part.via != null && !["cdp", "webview", "bidi"].includes(part.via)) errors.push('web part via must be "cdp", "webview" or "bidi"');
    if (part.engine != null && !["auto", "webview2", "wkwebview", "webkit2gtk"].includes(part.engine)) {
      errors.push('web part engine must be one of auto, webview2, wkwebview, webkit2gtk');
    }
    if (part.program != null) {
      if (!Array.isArray(part.program) || part.program.length === 0) errors.push("web part program must be a non-empty array of actions");
      else {
        for (const a of part.program) if (!PROGRAM_ACTIONS.includes(a)) errors.push(`unknown program action "${a}" (one of ${PROGRAM_ACTIONS.join(", ")})`);
        if (!part.js) errors.push("a web part that declares program needs js to use it");
      }
    }
    return { ok: errors.length === 0, errors, adapter: part.via === "webview" ? "native" : "web" };
  }
  if (part.kind === "native") return { ...validateNativePart(part), adapter: "native" };
  if (part.kind === "ui") {
    if (part.automation) {
      const a = part.automation, errors = [];
      if (typeof a !== "object") errors.push("ui automation must be an object");
      else {
        if (!UI_ACTIONS.includes(a.kind || a.action)) errors.push(`ui automation kind must be one of ${UI_ACTIONS.join(", ")}`);
        const hasPos = a.position && typeof a.position === "object" && Number.isFinite(a.position.x) && Number.isFinite(a.position.y);
        const where = Array.isArray(a.path) || typeof a.element === "string" || typeof a.selector === "string" || typeof a.identifier === "string" || hasPos;
        if (!where) errors.push("ui automation needs the element: path, identifier, position, element or selector");
      }
      return { ok: errors.length === 0, errors, adapter: "ui" };
    }
    return { ...validateOverlayPart(part), adapter: "ui" };
  }
  if (part.kind === "os") return { ...validateOsPart(part), adapter: "os" };
  if (part.kind === "audio") return { ...validateAudioPart(part), adapter: "audio" };
  if (part.kind === "system") return { ...validateSystemPart(part), adapter: "system" };
  if (part.kind === "pty") return { ...validatePtyPart(part), adapter: "pty" };
  if (part.kind === "network") return { ...validateNetworkPart(part), adapter: "network" };
  if (part.kind === "video") return { ...validateVideoPart(part), adapter: "video" };
  if (part.kind === "gpu") return { ...validateGpuPart(part), adapter: "gpu" };
  if (part.kind === "self") return { ...validateSelfPart(part), adapter: "self" };
  if (part.kind === "backend") {
    const ok = typeof part.feature === "string" && ID_PATTERN.test(part.feature);
    return { ok, errors: ok ? [] : ["backend part needs a feature id (letters, digits, '.', '_' or '-')"], adapter: "backend" };
  }
  return { ok: false, errors: [`unhandled part kind ${part.kind}`] };
}

// Which adapter applies a given part.
export function adapterForPart(part) {
  if (part.kind === "web") return part.via === "webview" ? "native" : "web";
  if (part.kind === "native") return "native";
  if (part.kind === "ui") return "ui";
  if (part.kind === "os") return "os";
  if (part.kind === "audio") return "audio";
  if (part.kind === "system") return "system";
  if (part.kind === "pty") return "pty";
  if (part.kind === "network") return "network";
  if (part.kind === "video") return "video";
  if (part.kind === "gpu") return "gpu";
  if (part.kind === "self") return "self";
  return null; // backend parts aren't applied through an adapter session
}
