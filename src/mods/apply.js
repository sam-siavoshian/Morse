// Applying and reverting a mod, transactionally across its parts.
//
// applyMod(mod, sessionsByAdapter, { backend }) applies every part of a mod —
// web/native/ui through the matching adapter session, backend parts through the
// backend manager. It is all-or-nothing: if any part fails, everything already
// applied for this mod is reverted and the error is returned. On success it
// returns a transaction with the live handles and a revert().
//
//   sessionsByAdapter = { web?: session, native?: session, ui?: session }
//   backend           = a backend manager (src/mods/backend.js) — only needed
//                       when the mod has a backend part.
//
// Note on backend parts: applying one deploys the feature (idempotent) and makes
// sure the backend is running. Reverting a mod reverts its adapter parts; it
// does NOT undeploy the feature, because features are shared, hot-loaded and
// harmless when idle, and another mod may use the same one. Remove a feature
// explicitly through the backend manager when nothing references it.

import { validateMod, adapterForPart } from "./schema.js";
import { screenPart } from "../adapters/boundaries.js";
import { applyBackendPart } from "./backend.js";

// Returns:
//   { ok:true, mod, parts:[{index, adapter, handle}], backend:[{feature}], revert }
//   { ok:false, error, failedIndex?, reverted:true }
export async function applyMod(mod, sessionsByAdapter = {}, { backend = null, validate = true } = {}) {
  if (validate) {
    const v = validateMod(mod);
    if (!v.ok) return { ok: false, error: `invalid mod: ${[...v.errors, ...v.partErrors.map(p => `part ${p.index}: ${p.errors.join(", ")}`)].join("; ")}` };
  }
  // A whole-mod boundary screen (request/title + per part) before anything runs.
  const modScreen = screenPart({ intent: mod.intent, title: mod.title, request: mod.request });
  if (!modScreen.ok) return { ok: false, error: modScreen.reason };

  const applied = [];      // { index, adapter, handle } for revert
  const backendParts = [];

  const rollback = async () => {
    for (const a of applied.reverse()) {
      const session = sessionsByAdapter[a.adapter];
      try { await session?.revert(a.handle); } catch {}
    }
    applied.length = 0;
  };

  for (let i = 0; i < mod.parts.length; i++) {
    const part = mod.parts[i];
    try {
      if (part.kind === "backend") {
        const r = await applyBackendPart(part, backend);
        backendParts.push({ index: i, feature: r.feature, endpoint: r.endpoint });
        continue;
      }
      const screen = screenPart(part);
      if (!screen.ok) throw new Error(screen.reason);
      const adapter = adapterForPart(part);
      const session = sessionsByAdapter[adapter];
      if (!session) throw new Error(`no ${adapter} session is attached for this part`);
      const { handle } = await session.apply(part);
      applied.push({ index: i, adapter, handle });
    } catch (e) {
      await rollback();
      return { ok: false, error: `part ${i} (${part.kind}) failed: ${e.message}`, failedIndex: i, reverted: true };
    }
  }

  const tx = {
    ok: true,
    mod,
    parts: applied.slice(),
    backend: backendParts.slice(),
    async revert() { return revertTransaction(tx, sessionsByAdapter); },
  };
  return tx;
}

// Revert a transaction (or any { parts:[{adapter,handle}] }) in reverse order.
// Returns { ok, failures:[{adapter, error}] }.
export async function revertTransaction(tx, sessionsByAdapter = {}) {
  const failures = [];
  const parts = (tx?.parts || []).slice().reverse();
  for (const p of parts) {
    const session = sessionsByAdapter[p.adapter];
    try { const ok = await session?.revert(p.handle); if (ok === false) failures.push({ adapter: p.adapter, error: "revert returned false" }); }
    catch (e) { failures.push({ adapter: p.adapter, error: e.message }); }
  }
  return { ok: failures.length === 0, failures };
}

// revertMod: revert a previously-applied mod given its transaction.
export async function revertMod(tx, sessionsByAdapter = {}) {
  return revertTransaction(tx, sessionsByAdapter);
}
