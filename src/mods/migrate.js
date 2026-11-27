// Migrating v1 mods to mod format v2.
//
// v1 had two mod shapes:
//   - a web mod (core/mod.js): { morse:1, id, title, prompt, match:{hosts,app},
//     target?, css, js, enabled, ... }
//   - a native ModSpec (native-dbi/schema.js): { morseNative:1, id, title,
//     match:{exe,format,arch}, target:{kind,module,...}, action:{kind,...},
//     active }
//
// v2 collapses both into one mod with a `parts` array. This maps each v1 shape
// onto v2, preserving id, title and the user's request where it exists, and
// turning the old css/js (or target/action) into a part. Matching moves from
// hosts/exe to the TargetContext-based { name, kind } (v1 mods have no
// TargetContext id, so they match by app name). The old locators are kept under
// match._legacy for reference only; nothing matches on them.

import { createMod, MOD_VERSION, ID_PATTERN, newId } from "./schema.js";

// v1 ids were free-form; v2 ids are file names. Keep a v1 id when it is safe.
const keepId = id => (typeof id === "string" && ID_PATTERN.test(id) ? id : newId());

// Is this a v1 mod (either flavour)?
export function isV1(mod) {
  return mod && (mod.morse === 1 || mod.morseNative === 1 || (mod.morse == null && (mod.css != null || mod.js != null) && mod.match));
}

export function migrateMod(v1) {
  if (!v1 || typeof v1 !== "object") return null;
  if (v1.morse === MOD_VERSION) return v1; // already v2
  if (v1.morseNative === 1) return migrateNative(v1);
  return migrateWeb(v1);
}

function migrateWeb(v1) {
  const parts = [];
  const part = { kind: "web" };
  if (typeof v1.css === "string" && v1.css) part.css = v1.css;
  if (typeof v1.js === "string" && v1.js) part.js = v1.js;
  if (part.css || part.js) parts.push(part);

  const match = {};
  if (v1.match?.app) { match.name = v1.match.app; match.kind = "electron"; }
  const legacy = {};
  if (Array.isArray(v1.match?.hosts)) legacy.hosts = v1.match.hosts;
  if (v1.match?.app) legacy.app = v1.match.app;

  const mod = createMod({
    id: keepId(v1.id), title: v1.title, request: v1.prompt || v1.title || "",
    match, parts, active: v1.enabled !== false, createdAt: v1.created,
  });
  if (Object.keys(legacy).length) mod.match._legacy = legacy;
  return mod;
}

function migrateNative(v1) {
  const parts = [];
  if (v1.target && v1.action) parts.push({ kind: "native", target: v1.target, action: v1.action });
  const match = {};
  const legacy = {};
  if (v1.match?.exe) { legacy.exe = v1.match.exe; match.name = v1.match.exe.split(/[\\/]/).pop(); match.kind = "native"; }
  if (v1.match?.format) legacy.format = v1.match.format;
  if (v1.match?.arch) legacy.arch = v1.match.arch;

  const mod = createMod({
    id: keepId(v1.id), title: v1.title, request: v1.title || "",
    match, parts, active: v1.active === true,
  });
  if (Object.keys(legacy).length) mod.match._legacy = legacy;
  return mod;
}

// Migrate a batch, skipping (and reporting) any that can't be read.
export function migrateAll(v1mods = []) {
  const out = [], skipped = [];
  for (const m of v1mods) {
    try { const v2 = migrateMod(m); if (v2) out.push(v2); else skipped.push({ id: m?.id, error: "unrecognised shape" }); }
    catch (e) { skipped.push({ id: m?.id, error: e.message }); }
  }
  return { mods: out, skipped };
}
