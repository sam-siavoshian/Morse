// Matching a saved mod to a TargetContext.
//
// A mod's `match` says which app and versions it belongs to:
//   { id?, name?, kind?, versions?:[string] }
// The most reliable key is `id` (TargetContext.id is stable per app: bundle id
// or exe-path hash). Without an id, the name must match (kind alone is too
// broad). versions, when present, narrows to those app versions, and a target
// whose version is unknown doesn't match a version-pinned mod. A broken or
// empty match matches nothing, so a bad mod can't attach itself to every app.

export function matchDescriptor(m, target) {
  if (!m || typeof m !== "object" || Object.keys(m).length === 0 || !target) return false;
  if (m.id) { if (!target.id || m.id !== target.id) return false; }
  else if (!m.name || !target.name || String(m.name).toLowerCase() !== String(target.name).toLowerCase()) return false;
  if (m.kind && target.kind && m.kind !== target.kind) return false;
  if (Array.isArray(m.versions) && m.versions.length && (target.version == null || !m.versions.includes(String(target.version)))) return false;
  return true;
}

export function modMatches(mod, target) {
  if (!mod || typeof mod !== "object" || !target) return false;
  if (mod.scope === "system") return target.id === "system" || target.kind === "system";
  if (Array.isArray(mod.targets) && mod.targets.length) {
    return mod.targets.some((t) => matchDescriptor(t, target));
  }
  const m = mod.match && typeof mod.match === "object" ? mod.match : null;
  return matchDescriptor(m, target);
}

// For a multi-app mod (`mod.targets`), return the subset of parts that belong
// to `target` (plus shared `backend` parts and untargeted parts). For single-app
// mods, returns `mod.parts` unchanged.
export function partsForTarget(mod, target) {
  const parts = Array.isArray(mod?.parts) ? mod.parts : [];
  if (!Array.isArray(mod?.targets) || !mod.targets.length || !target) return parts;
  const matched = mod.targets.filter((t) => matchDescriptor(t, target));
  if (!matched.length) return [];
  const keys = new Set(matched.flatMap((t) => [t.key, t.id, t.name].filter(Boolean).map((s) => String(s).toLowerCase())));
  return parts.filter((p) => {
    if (!p || p.kind === "backend" || !p.target) return true;
    return keys.has(String(p.target).toLowerCase());
  });
}

// The saved mods that match a target.
export function modsForTarget(mods, target) {
  return (mods || []).filter(mod => modMatches(mod, target));
}

// Build a match object from a TargetContext (what a freshly authored mod gets).
export function matchFor(target, { pinVersion = false } = {}) {
  const m = {};
  if (target?.id) m.id = target.id;
  if (target?.name) m.name = target.name;
  if (target?.kind) m.kind = target.kind;
  if (pinVersion && target?.version) m.versions = [String(target.version)];
  return m;
}
