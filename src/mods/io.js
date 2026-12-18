// Export / import a mod as a .morse.json file: the portable, shareable form.
//
// Export strips local-only run state (safe-start crash counts) and wraps the mod
// with a small envelope so an importer can tell what it is and refuse something
// that isn't a Morse mod. Import validates and re-ids on request so importing
// your own export back doesn't collide.

import { validateMod, newId, MOD_VERSION } from "./schema.js";
import { stripState } from "./safe-start.js";
import { migrateMod, isV1 } from "./migrate.js";

export const ENVELOPE = "morse.mod";
const OUTSIDE_KINDS = new Set(["os", "pty", "system", "network", "video", "gpu"]);
const routeDest = (to) => { const p = String(to || "").split(":"); return p.length >= 3 ? p[1] : p[0]; };
export const EXPORT_EXT = ".morse.json";

// A JSON string ready to write to <title>.morse.json.
export function exportMod(mod) {
  const v = validateMod(mod);
  if (!v.ok) throw new Error(`can't export an invalid mod: ${v.errors.join("; ")}`);
  const envelope = {
    _format: ENVELOPE,
    _v: 1,
    exportedAt: new Date().toISOString(),
    mod: stripState({ ...mod, active: mod.active !== false }),
  };
  return JSON.stringify(envelope, null, 2);
}

// Parse a .morse.json string (or object). Returns { ok, mod } | { ok:false, error }.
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
  const clean = stripState(mod);
  if (reId) clean.id = newId();
  // A shared feature is someone else's code that runs inside the app. It
  // arrives turned off, so nothing runs until the person turns it on.
  clean.active = false;
  return { ok: true, mod: clean };
}

// A safe filename for an exported mod.
export function exportFilename(mod) {
  const base = String(mod?.title || mod?.id || "mod").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48) || "mod";
  return `${base}${EXPORT_EXT}`;
}
