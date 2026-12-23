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
// Backend parts go first, so the feature is up before any client part's code
// calls it, and each one is granted to the client adapter sessions that can
// route to it (grantBackend): the web page, and native-injected code, may then
// reach that feature through morse.backend(): a page only while a part of the
// mod is on it (each web part is told the mod's features). Revert takes the
// grant back. It does not undeploy the feature: features are shared, idle when
// unused, and another mod may use the same one.
//
// A web part may also declare `program: [actions]` — the runtime capability a
// saved feature uses to list and open the program's own tabs through Morse
// (src/adapters/web/program-bridge.js). Like a backend grant, applying it mints
// a secret capability token via sessions.web.grantProgram(actions); the token
// is handed to that part's apply() (as part.programToken) so it reaches only
// that mod's kit code, and the release is stored on the transaction so revert
// revokes it. A page script that never received the token gets nothing.
//
// Returns { ok:true, mod, parts:[{ index, adapter, handle }], backend:[{ index, feature }],
//           program:[{ index, actions }] }  or { ok:false, error, failedIndex? }.
// revertTransaction(tx, sessions?) undoes a transaction; calling it again only
// retries what didn't revert the first time.

import { validateMod, adapterForPart } from "./schema.js";
import { applyBackendPart } from "./backend.js";

const STATE = Symbol("morse.tx");

export async function applyMod(mod, sessions = {}, { backend = null, validate = true, sessionsByTarget = null, live = null } = {}) {
  if (validate) {
    const v = validateMod(mod);
    if (!v.ok) return { ok: false, error: `invalid mod: ${[...v.errors, ...v.partErrors.map(p => `part ${p.index}: ${p.errors.join(", ")}`)].join("; ")}` };
  }

  const tx = { ok: true, mod, parts: [], backend: [], program: [] };
  Object.defineProperty(tx, STATE, { value: { sessions, sessionsByTarget: sessionsByTarget || {}, releases: [] } });
  const order = mod.parts.map((part, index) => ({ part, index }))
    .sort((a, b) => (a.part.kind === "backend" ? 0 : 1) - (b.part.kind === "backend" ? 0 : 1));

  const allSessionMaps = [sessions, ...Object.values(sessionsByTarget || {})].filter(Boolean);

  for (const { part, index } of order) {
    try {
      live?.(); // stopped: the parts that are on go again, and the rest never goes on
      if (part.kind === "backend") {
        const { feature, endpoint } = await applyBackendPart(part, backend);
        tx.backend.push({ index, feature });
        // Grant the feature to every client adapter across primary and secondary targets.
        for (const sm of allSessionMaps) {
          if (typeof sm.web?.grantBackend === "function") tx[STATE].releases.push(sm.web.grantBackend(feature, endpoint));
          if (typeof sm.native?.grantBackend === "function") tx[STATE].releases.push(sm.native.grantBackend(feature, endpoint));
          if (typeof sm.ui?.grantBackend === "function") tx[STATE].releases.push(sm.ui.grantBackend(feature, endpoint));
        }
        continue;
      }
      const adapter = adapterForPart(part);
      const targetKey = part.targetKey || (part.kind !== "native" && typeof part.target === "string" ? part.target : null);
      const sessionMap = (targetKey && sessionsByTarget?.[targetKey]) || sessions;
      const session = sessionMap[adapter];
      if (!session) throw new Error(`no ${adapter} adapter is attached for ${targetKey ? `target "${targetKey}"` : "this part"}`);
      // A web part's declared program capability: mint the grant and hand its
      // token to this part (like the backend endpoint grant above), so the
      // saved feature's own code — and only it — can use morse.program.
      let applied = part;
      if (part.kind === "web" && Array.isArray(part.program) && part.program.length && typeof session.grantProgram === "function") {
        const grant = session.grantProgram(part.program);
        tx[STATE].releases.push(grant.release);
        applied = { ...part, programToken: grant.token };
        tx.program.push({ index, actions: [...part.program] });
      }
      const { handle } = await applyFor(tx, session, applied);
      tx.parts.push({ index, adapter, handle, ...(targetKey ? { targetKey } : {}) });
    } catch (e) {
      await revertTransaction(tx);
      return { ok: false, error: `part ${index} (${part.kind}) failed: ${e.message}`, failedIndex: index };
    }
  }
  routeOverlayText(tx, sessions);
  routeModEvents(tx, mod, sessions, sessionsByTarget || {});
  return tx;
}

// A self or web part learns which mod it belongs to, and that mod's Backend
// features (applied first): its page may call those. From here, never from the
// part (src/adapters/self, src/adapters/web).
// A page may also call the ones the mod's js names: code is the js of all its parts.
function applyFor({ mod, backend }, session, part) {
  if (part.kind !== "self" && part.kind !== "web") return session.apply(part);
  const info = { id: mod.id, title: mod.title, features: backend.map((b) => b.feature) };
  if (part.kind === "web") info.code = [...mod.parts, ...(mod.routes || []).map((r) => r.part)].map((p) => p?.js).filter((js) => typeof js === "string").join("\n");
  return session.apply(part, { mod: info });
}

// Cross-part / cross-app event bus: forwards events emitted by one adapter session
// (either 2-part `adapter:event` or 3-part multi-app `targetKey:adapter:event`)
// to another adapter's action or handler declared in `mod.routes`.
function resolveEndpoint(spec, sessions, sessionsByTarget) {
  const parts = String(spec || "").split(":");
  if (parts.length >= 3) {
    const [tKey, adapter, op] = parts;
    return { session: sessionsByTarget?.[tKey]?.[adapter] || null, op };
  }
  const [adapter, op] = parts;
  return { session: sessions?.[adapter] || null, op };
}

function routeModEvents(tx, mod, sessions, sessionsByTarget = {}) {
  const routes = Array.isArray(mod?.routes) ? mod.routes : [];
  if (!routes.length) return;
  for (const r of routes) {
    const { session: src, op: srcEvent } = resolveEndpoint(r.from, sessions, sessionsByTarget);
    const { session: dst, op: dstOp } = resolveEndpoint(r.to, sessions, sessionsByTarget);
    if (!src || typeof src.on !== "function" || !srcEvent || !dst) continue;
    const off = src.on(srcEvent, (payload) => {
      try {
        if (r.match && typeof r.match === "object") {
          for (const [k, v] of Object.entries(r.match)) if (payload?.[k] !== v) return;
        }
        if (dstOp === "setText" && typeof dst.setText === "function") {
          const key = r.key || payload?.key || "e0";
          const text = typeof r.text === "string" ? r.text : String(payload?.text ?? payload?.data ?? "");
          dst.setText(key, text);
        } else if (dstOp === "act" && typeof dst.act === "function" && r.action) {
          Promise.resolve(dst.act(r.action)).catch(() => {});
        } else if (dstOp === "apply" && typeof dst.apply === "function" && r.part) {
          // Only a part of the destination's own kind (validateMod checks it too).
          const adapter = String(r.to).split(":").length >= 3 ? String(r.to).split(":")[1] : String(r.to).split(":")[0];
          if (r.part.kind === adapter) Promise.resolve(applyFor(tx, dst, r.part)).catch(() => {});
        } else if (typeof dst.emit === "function") {
          dst.emit(dstOp || "event", { route: r, payload });
        }
      } catch {}
    });
    if (typeof off === "function") tx[STATE].releases.push(off);
  }
}

// A mod with native parts and a ui overlay part: what its injected code shows
// with morse.overlay.set(id, text) goes to this mod's overlays (and no other
// mod's); revert stops it with the other releases.
function routeOverlayText(tx, sessions) {
  const overlayIds = tx.parts.filter(p => p.adapter === "ui" && p.handle?.id && !p.handle.oneShot).map(p => p.handle.id);
  const nativeIds = new Set(tx.parts.filter(p => p.adapter === "native" && p.handle?.id).map(p => p.handle.id));
  if (!overlayIds.length || !nativeIds.size) return;
  if (typeof sessions.native?.on !== "function" || typeof sessions.ui?.setText !== "function") return;
  const off = sessions.native.on("ui", (e) => {
    if (e?.id != null && !nativeIds.has(e.id)) return;
    try { sessions.ui.setText(e.key, e.text, { ids: overlayIds }); } catch {}
  });
  if (typeof off === "function") tx[STATE].releases.push(off);
}

// { ok, failures:[{ adapter, index, error }] }. `sessions` defaults to the ones
// the transaction was applied with.
// Which of the mod's parts an applied adapter handle came from, or -1.
export function partIndexOf(tx, adapter, handleId) {
  if (typeof handleId !== "string") return -1;
  const hit = (tx?.parts || []).find((p) => p.adapter === adapter && p.handle?.id === handleId);
  return hit ? hit.index : -1;
}

export async function revertTransaction(tx, sessions) {
  if (!tx || !Array.isArray(tx.parts)) return { ok: false, failures: [{ error: "not a transaction from applyMod" }] };
  if (tx.parts.some(p => !p || !p.handle || !p.adapter)) return { ok: false, failures: [{ error: "that is a mod, not the transaction applyMod returned; nothing was reverted" }] };
  const state = tx[STATE] || { sessions: {}, sessionsByTarget: {}, releases: [] };
  const by = sessions || state.sessions;
  const byTarget = state.sessionsByTarget || {};
  const failures = [];
  for (const p of tx.parts.slice().reverse()) {
    if (p.reverted) continue;
    const session = (p.targetKey && byTarget[p.targetKey]?.[p.adapter]) || by[p.adapter];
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
