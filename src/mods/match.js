// Matching a saved mod to a TargetContext.
//
// A mod's `match` says which app and versions it belongs to:
//   { id?, name?, kind?, versions?:[string] }
// The most reliable key is `id` (TargetContext.id is stable per app: bundle id
// or exe-path hash). Without an id, the name must match (kind alone is too
// broad). versions, when present, narrows to those app versions, and a target
// whose version is unknown doesn't match a version-pinned mod. A broken or
// empty match matches nothing, so a bad mod can't attach itself to every app.

export function modMatches(mod, target) {
  if (!mod || typeof mod !== "object" || !target) return false;
  const m = mod.match && typeof mod.match === "object" ? mod.match : null;
  if (!m || Object.keys(m).length === 0) return false; // no match ⇒ matches nothing

  // id is authoritative when both sides have it.
  if (m.id) { if (!target.id || m.id !== target.id) return false; }
  else if (!m.name || !target.name || String(m.name).toLowerCase() !== String(target.name).toLowerCase()) return false;
  if (m.kind && target.kind && m.kind !== target.kind) return false;
  if (Array.isArray(m.versions) && m.versions.length && (target.version == null || !m.versions.includes(String(target.version)))) return false;
  return true;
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
