// Applying and reverting a mod, transactionally across its parts.
//
// applyMod(mod, sessions, { backend }) applies every part of a mod: web,
// native and ui parts through the adapter session of that name, backend parts
// through the backend manager. All or nothing: if any part fails, everything
// already applied for this mod is reverted and the error is returned.
//
//   sessions = { web?, native?, ui? }  adapter sessions (src/adapters)
//   backend  = { ensureRunning(), deployFeature(idOrDir) }  only for backend parts
//
// Backend parts go first, so the feature is up before any web part's code
// calls it, and each one is granted to the web session (grantBackend): the page
// may then reach that feature, and no other, through morse.backend(). Revert
// takes the grant back. It does not undeploy the feature: features are shared,
// idle when unused, and another mod may use the same one.
//
// Returns { ok:true, mod, parts:[{ index, adapter, handle }], backend:[{ index, feature }] }
//      or { ok:false, error, failedIndex? }.
// revertTransaction(tx, sessions?) undoes a transaction; calling it again only
// retries what didn't revert the first time.

import { validateMod, adapterForPart } from "./schema.js";
import { screenPart } from "../adapters/boundaries.js";
import { applyBackendPart } from "./backend.js";

const STATE = Symbol("morse.tx");

export async function applyMod(mod, sessions = {}, { backend = null, validate = true } = {}) {
  if (validate) {
    const v = validateMod(mod);
    if (!v.ok) return { ok: false, error: `invalid mod: ${[...v.errors, ...v.partErrors.map(p => `part ${p.index}: ${p.errors.join(", ")}`)].join("; ")}` };
  }
  const modScreen = screenPart({ intent: mod.intent, title: mod.title, request: mod.request, description: mod.description });
  if (!modScreen.ok) return { ok: false, error: modScreen.reason };

  const tx = { ok: true, mod, parts: [], backend: [] };
  Object.defineProperty(tx, STATE, { value: { sessions, releases: [] } });
  const order = mod.parts.map((part, index) => ({ part, index }))
    .sort((a, b) => (a.part.kind === "backend" ? 0 : 1) - (b.part.kind === "backend" ? 0 : 1));

  for (const { part, index } of order) {
    try {
      const screen = screenPart(part);
      if (!screen.ok) throw new Error(screen.reason);
      if (part.kind === "backend") {
        const { feature, endpoint } = await applyBackendPart(part, backend);
        tx.backend.push({ index, feature });
        if (typeof sessions.web?.grantBackend === "function") tx[STATE].releases.push(sessions.web.grantBackend(feature, endpoint));
        continue;
      }
      const adapter = adapterForPart(part);
      const session = sessions[adapter];
      if (!session) throw new Error(`no ${adapter} adapter is attached for this part`);
      const { handle } = await session.apply(part);
      tx.parts.push({ index, adapter, handle });
    } catch (e) {
      await revertTransaction(tx);
      return { ok: false, error: `part ${index} (${part.kind}) failed: ${e.message}`, failedIndex: index };
    }
  }
  return tx;
}

// { ok, failures:[{ adapter, index, error }] }. `sessions` defaults to the ones
// the transaction was applied with.
export async function revertTransaction(tx, sessions) {
  if (!tx || !Array.isArray(tx.parts)) return { ok: false, failures: [{ error: "not a transaction from applyMod" }] };
  if (tx.parts.some(p => !p || !p.handle || !p.adapter)) return { ok: false, failures: [{ error: "that is a mod, not the transaction applyMod returned; nothing was reverted" }] };
  const state = tx[STATE] || { sessions: {}, releases: [] };
  const by = sessions || state.sessions;
  const failures = [];
  for (const p of tx.parts.slice().reverse()) {
    if (p.reverted) continue;
    const session = by[p.adapter];
    if (!session) { failures.push({ adapter: p.adapter, index: p.index, error: `no ${p.adapter} session to revert with` }); continue; }
    try {
      if ((await session.revert(p.handle)) === false) failures.push({ adapter: p.adapter, index: p.index, error: "the adapter couldn't revert it" });
      else p.reverted = true;
    } catch (e) { failures.push({ adapter: p.adapter, index: p.index, error: e.message }); }
  }
  for (const release of state.releases.splice(0)) { try { release(); } catch {} }
  return { ok: failures.length === 0, failures };
}

export const revertMod = revertTransaction;
