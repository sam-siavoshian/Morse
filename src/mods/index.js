// src/mods — mod format v2: schema, store, apply/revert, safe start, migration,
// export/import, and matching mods to a TargetContext. The public surface.
//
// A mod is data (ARCHITECTURE.md): what the user asked for, which app it belongs
// to, and the parts that implement it (web/native/ui/backend). This module owns
// the mod's whole lifecycle except the adapters themselves (src/adapters) and
// the Morse Backend (src/backend); it drives them through the one adapter
// interface and the small backend interface in backend.js.

export { MOD_VERSION, PART_KINDS, createMod, newId, validateMod, validatePart, adapterForPart, normalizeMatch } from "./schema.js";
export { createStore, store } from "./store.js";
export { modMatches, modsForTarget, matchFor } from "./match.js";
export { applyMod, revertMod, revertTransaction } from "./apply.js";
export { assertBackend, applyBackendPart, fakeBackend } from "./backend.js";
export { CRASH_LIMIT, initialState, getState, isSafeToApply, recordApplied, recordClean, recordCrash, clearSafeStart, stripState } from "./safe-start.js";
export { isV1, migrateMod, migrateAll } from "./migrate.js";
export { exportMod, importMod, exportFilename, ENVELOPE, EXPORT_EXT } from "./io.js";

import { createStore } from "./store.js";
import { applyMod, revertTransaction } from "./apply.js";
import { validateMod } from "./schema.js";
import { modsForTarget } from "./match.js";
import { isSafeToApply, recordApplied, recordCrash, recordClean, clearSafeStart } from "./safe-start.js";
import { migrateMod, isV1 } from "./migrate.js";

// A small facade over a store that drives apply/revert and safe start. The
// service uses this; everything is injectable for tests.
export class ModManager {
  constructor({ store = createStore(), backend = null } = {}) {
    this.store = store;
    this.backend = backend;
    this.live = new Map(); // mod id -> transaction (so we can revert later)
  }

  async all() { const { mods, skipped } = await this.store.list(); return { mods, skipped }; }

  // Save (validating + migrating a v1 mod on the way in).
  async save(mod) {
    let m = mod;
    if (isV1(m)) m = migrateMod(m);
    const v = validateMod(m);
    if (!v.ok) throw new Error(`invalid mod: ${v.errors.join("; ")}`);
    return this.store.save(m);
  }

  async remove(id) {
    const tx = this.live.get(id);
    if (tx) { await revertTransaction(tx, tx._sessions || {}); this.live.delete(id); }
    return this.store.remove(id);
  }

  // Turn a mod on/off. Turning it on clears any safe-start disable.
  async toggle(id, on) {
    const mod = await this.store.get(id);
    if (!mod) return null;
    let next = { ...mod, active: !!on };
    if (on) next = clearSafeStart(next);
    return this.store.save(next);
  }

  // Apply one saved mod live and remember the transaction for later revert.
  async apply(mod, sessionsByAdapter) {
    const tx = await applyMod(mod, sessionsByAdapter, { backend: this.backend });
    if (tx.ok) { tx._sessions = sessionsByAdapter; this.live.set(mod.id, tx); await this.store.save(recordApplied(mod)); }
    return tx;
  }

  async revert(id) {
    const tx = this.live.get(id);
    if (!tx) return { ok: true, failures: [] };
    const r = await revertTransaction(tx, tx._sessions || {});
    this.live.delete(id);
    return r;
  }

  // Safe start: apply every matching, safe-to-apply mod for a target. A mod that
  // fails to apply, or that we're told crashed the target, is recorded; two
  // crashes disable it.
  async applyForTarget(target, sessionsByAdapter) {
    const { mods } = await this.store.list();
    const wanted = modsForTarget(mods, target).filter(isSafeToApply);
    const results = [];
    for (const mod of wanted) {
      const tx = await this.apply(mod, sessionsByAdapter);
      results.push({ id: mod.id, ok: tx.ok, error: tx.ok ? undefined : tx.error });
    }
    return results;
  }

  // The service calls these when it attributes a crash / a clean run to a mod.
  async noteCrash(id) { const mod = await this.store.get(id); if (mod) return this.store.save(recordCrash(mod)); }
  async noteClean(id) { const mod = await this.store.get(id); if (mod) return this.store.save(recordClean(mod)); }
}
