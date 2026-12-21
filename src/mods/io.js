// Export / import a mod as a .morse.json file: the portable, shareable form.
//
// Export strips local-only run state (safe-start crash counts) and wraps the mod
// with a small envelope so an importer can tell what it is and refuse something
// that isn't a Morse mod. Import validates and re-ids on request so importing
// your own export back doesn't collide.
//
// One package: a change with a backend part carries that Morse Backend
// feature's files too (envelope `features: { <id>: { "feature.json": …,
// "handler.js": …, "migrations/001.sql": … } }`), so the whole feature (the
// part in the app, its server, its database's migrations) travels as one file.
// Import checks them here; the service keeps them aside and deploys them only
// when the person turns the change on (src/service/compose.js).

import { validateMod, newId, MOD_VERSION } from "./schema.js";
import { stripState } from "./safe-start.js";
import { migrateMod, isV1 } from "./migrate.js";

export const ENVELOPE = "morse.mod";
const OUTSIDE_KINDS = new Set(["os", "pty", "system", "network", "video", "gpu"]);
const routeDest = (to) => { const p = String(to || "").split(":"); return p.length >= 3 ? p[1] : p[0]; };
export const EXPORT_EXT = ".morse.json";

// What an imported feature may not ask for: running commands, reading and
// writing the person's files, starting helper programs. Like the outside
// parts above, those are asked about when Morse builds them.
const OUTSIDE_CAPABILITIES = new Set(["host_exec", "fs_local", "daemon"]);
const FEATURE_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const MAX_FEATURE_BYTES = 30 * 1024 * 1024;

const backendFeatures = (mod) => [...new Set((mod?.parts || []).filter((p) => p?.kind === "backend" && p.feature).map((p) => p.feature))];

// A JSON string ready to write to <title>.morse.json. `features`: the files of
// each backend part's feature ({ id: files }), from the Morse Backend.
export function exportMod(mod, { features = null } = {}) {
  const v = validateMod(mod);
  if (!v.ok) throw new Error(`can't export an invalid mod: ${v.errors.join("; ")}`);
  // A backend part's `dir` is where it was built on this computer: not shared.
  const clean = stripState({ ...mod, active: mod.active !== false });
  clean.parts = (clean.parts || []).map((p) => { if (p?.kind !== "backend" || !("dir" in p)) return p; const { dir, ...rest } = p; return rest; });
  const carried = {};
  for (const id of backendFeatures(mod)) if (features?.[id]) carried[id] = features[id];
  const envelope = {
    _format: ENVELOPE,
    _v: Object.keys(carried).length ? 2 : 1,
    exportedAt: new Date().toISOString(),
    mod: clean,
    ...(Object.keys(carried).length && { features: carried }),
  };
  return JSON.stringify(envelope, null, 2);
}

// The safe relative path of a file in a feature folder, or null.
function safeRel(rel) {
  if (typeof rel !== "string" || !rel || rel.length > 200) return null;
  if (rel.includes("\\") || rel.includes("\0") || rel.startsWith("/") || /^[A-Za-z]:/.test(rel)) return null;
  const segs = rel.split("/");
  if (segs.some((x) => !x || x === "." || x === ".." || x.startsWith(".") || x === "node_modules")) return null;
  // Package-manager files: the Backend installs from package.json by version.
  if (/^(package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|bunfig\.toml)$/i.test(segs.at(-1))) return null;
  return rel;
}

// Check the features an export carries: { ok, features, missing } | { ok:false, error }.
export function checkFeatures(mod, features) {
  const wanted = backendFeatures(mod);
  if (features == null) return { ok: true, features: {}, missing: wanted };
  if (typeof features !== "object" || Array.isArray(features)) return { ok: false, error: "the file's features aren't readable" };
  const out = {};
  let total = 0;
  for (const [id, files] of Object.entries(features)) {
    if (!FEATURE_ID.test(id)) return { ok: false, error: `the file carries a feature with a bad name: ${JSON.stringify(id).slice(0, 80)}` };
    if (!wanted.includes(id)) return { ok: false, error: `the file carries a feature "${id}" that no part of the change uses` };
    if (!files || typeof files !== "object" || Array.isArray(files)) return { ok: false, error: `feature "${id}" has no files` };
    for (const [rel, body] of Object.entries(files)) {
      if (!safeRel(rel)) return { ok: false, error: `feature "${id}" has a file at a path that isn't allowed: ${JSON.stringify(rel).slice(0, 80)}` };
      const text = typeof body === "string" ? body : body && typeof body.base64 === "string" ? body.base64 : null;
      if (text == null) return { ok: false, error: `feature "${id}": ${rel} isn't text or base64` };
      if ((total += text.length) > MAX_FEATURE_BYTES) return { ok: false, error: "the features in this file are larger than 30 MiB" };
    }
    let manifest;
    try { manifest = JSON.parse(files["feature.json"]); } catch { return { ok: false, error: `feature "${id}" has no readable feature.json` }; }
    if (manifest?.id !== id) return { ok: false, error: `feature "${id}"'s feature.json names another id` };
    const perm = manifest.permissions || {};
    const outside = [...(Array.isArray(perm.capabilities) ? perm.capabilities : []).filter((c) => OUTSIDE_CAPABILITIES.has(c)), ...(Array.isArray(perm.commands) && perm.commands.length ? ["commands"] : []), ...(Array.isArray(perm.paths) && perm.paths.length ? ["folders"] : [])];
    if (outside.length) return { ok: false, error: `this shared feature's server part "${id}" asks to use ${[...new Set(outside)].join(", ")} on this computer, which can't be imported. Ask Morse to build it instead, so you see what it does first.` };
    out[id] = files;
  }
  return { ok: true, features: out, missing: wanted.filter((id) => !out[id]) };
}

// Parse a .morse.json string (or object). Returns { ok, mod, features, missing }
// | { ok:false, error }. features: the backend features the file carries
// (checked); missing: backend features the change uses that it doesn't carry.
// Accepts a bare mod too (not just the envelope) and migrates a v1 mod on import.
export function importMod(input, { reId = true } = {}) {
  let data;
  if (typeof input === "string") { try { data = JSON.parse(input); } catch (e) { return { ok: false, error: `not valid JSON: ${e.message}` }; } }
  else data = input;
  if (!data || typeof data !== "object") return { ok: false, error: "nothing to import" };

  let mod = data._format === ENVELOPE ? data.mod : data;
  if (!mod || typeof mod !== "object") return { ok: false, error: "no mod in the file" };

  if (isV1(mod)) mod = migrateMod(mod);
  if (mod.morse !== MOD_VERSION) return { ok: false, error: `unsupported mod version ${mod.morse}` };

  const v = validateMod(mod);
  if (!v.ok) return { ok: false, error: `invalid mod: ${[...v.errors, ...v.partErrors.map(p => `part ${p.index}: ${p.errors.join(", ")}`)].join("; ")}` };

  // Parts that act outside the app (run commands, type into terminals, watch
  // the clipboard, the screen or the network) are asked about when Morse builds
  // them, which an imported file skips: those are built here, never imported.
  const outside = [
    ...(mod.parts || []).filter((p) => OUTSIDE_KINDS.has(p?.kind)).map((p) => p.kind),
    ...(Array.isArray(mod.routes) ? mod.routes : []).filter((r) => (r?.part || r?.action) && OUTSIDE_KINDS.has(routeDest(r.to))).map((r) => routeDest(r.to)),
  ];
  if (outside.length || mod.scope === "system" || mod.targets != null) {
    return { ok: false, error: `this shared feature ${outside.length ? `uses ${[...new Set(outside)].join(", ")} parts` : "works outside one app"}, which can't be imported. Ask Morse to build it instead, so you see what it does first.` };
  }
  const feats = checkFeatures(mod, data._format === ENVELOPE ? data.features : null);
  if (!feats.ok) return { ok: false, error: feats.error };
  const clean = stripState(mod);
  // Where a part was built on someone else's computer means nothing here.
  clean.parts = (clean.parts || []).map((p) => { if (p?.kind !== "backend" || !("dir" in p)) return p; const { dir, ...rest } = p; return rest; });
  if (reId) clean.id = newId();
  // A shared feature is someone else's code that runs inside the app. It
  // arrives turned off, so nothing runs until the person turns it on.
  clean.active = false;
  return { ok: true, mod: clean, features: feats.features, missing: feats.missing };
}

// A safe filename for an exported mod.
export function exportFilename(mod) {
  const base = String(mod?.title || mod?.id || "mod").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48) || "mod";
  return `${base}${EXPORT_EXT}`;
}
