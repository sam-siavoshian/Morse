// Mod format v2 (ARCHITECTURE.md): schema + validation.
//
//   { morse: 2, id, title, request, createdAt,
//     match: { id, name, kind, versions? },
//     parts: [
//       { kind:"web",     css?, js?, where? },        // where: informational only (which page/view), not enforced
//       { kind:"native",  target:{ kind:"export"|"signature"|"offset", … },
//                         action:{ kind:"observe"|"replace"|"advanced", … } },
//       { kind:"ui",      overlay?, automation? },
//       { kind:"backend", feature:"<feature id>" }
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

// Ids become file names in the store; keep them to a safe alphabet.
export const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
import { ACTION_KINDS as UI_ACTIONS } from "../adapters/ui/ax.js";

export const MOD_VERSION = 2;
export const PART_KINDS = ["web", "native", "ui", "backend"];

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

export function createMod({ id, title, request, match, parts, active, createdAt } = {}) {
  return {
    morse: MOD_VERSION,
    id: id || newId(),
    title: title || (request ? String(request).slice(0, 48) : "Untitled mod"),
    request: request || "",
    createdAt: createdAt || new Date().toISOString(),
    match: normalizeMatch(match),
    parts: Array.isArray(parts) ? parts : [],
    active: active !== false,
  };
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
  if (!Array.isArray(mod.parts)) bad("mod.parts must be an array");
  else if (mod.parts.length === 0) bad("mod has no parts");
  else mod.parts.forEach((p, i) => {
    const v = validatePart(p);
    if (!v.ok) partErrors.push({ index: i, errors: v.errors });
  });

  return { ok: errors.length === 0 && partErrors.length === 0, errors, partErrors };
}

// Validate one part by kind, delegating to the adapter validators where they
// exist. Returns { ok, errors, adapter }.
export function validatePart(part) {
  if (!part || typeof part !== "object") return { ok: false, errors: ["part is not an object"] };
  if (!PART_KINDS.includes(part.kind)) return { ok: false, errors: [`part.kind must be one of ${PART_KINDS.join(", ")}`] };

  if (part.kind === "web") {
    const errors = [];
    if (!part.css && !part.js) errors.push("web part needs css and/or js");
    if (part.css != null && typeof part.css !== "string") errors.push("web part css must be a string");
    if (part.js != null && typeof part.js !== "string") errors.push("web part js must be a string");
    if (part.program != null) {
      if (!Array.isArray(part.program) || part.program.length === 0) errors.push("web part program must be a non-empty array of actions");
      else {
        for (const a of part.program) if (!PROGRAM_ACTIONS.includes(a)) errors.push(`unknown program action "${a}" (one of ${PROGRAM_ACTIONS.join(", ")})`);
        if (!part.js) errors.push("a web part that declares program needs js to use it");
      }
    }
    return { ok: errors.length === 0, errors, adapter: "web" };
  }
  if (part.kind === "native") return { ...validateNativePart(part), adapter: "native" };
  if (part.kind === "ui") {
    if (part.automation) {
      const a = part.automation, errors = [];
      if (typeof a !== "object") errors.push("ui automation must be an object");
      else {
        if (!UI_ACTIONS.includes(a.kind || a.action)) errors.push(`ui automation kind must be one of ${UI_ACTIONS.join(", ")}`);
        const where = Array.isArray(a.path) || typeof a.element === "string" || typeof a.selector === "string";
        if (!where) errors.push("ui automation needs the element: path, element or selector");
      }
      return { ok: errors.length === 0, errors, adapter: "ui" };
    }
    return { ...validateOverlayPart(part), adapter: "ui" };
  }
  if (part.kind === "backend") {
    const ok = typeof part.feature === "string" && ID_PATTERN.test(part.feature);
    return { ok, errors: ok ? [] : ["backend part needs a feature id (letters, digits, '.', '_' or '-')"], adapter: "backend" };
  }
  return { ok: false, errors: [`unhandled part kind ${part.kind}`] };
}

// Which adapter applies a given part.
export function adapterForPart(part) {
  if (part.kind === "web") return "web";
  if (part.kind === "native") return "native";
  if (part.kind === "ui") return "ui";
  return null; // backend parts aren't applied through an adapter session
}
