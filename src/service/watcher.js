// The process watcher. When an app with saved mods starts, re-apply its mods
// (safe start: a mod that crashed its target is disabled); when it exits, clean
// up the adapter session. Designed for low idle cost: one cheap target list on
// a slow interval, diffed against what we already track. No work happens while
// nothing with saved mods is running.

import { RpcError } from "./errors.js";

const ADAPTER_FOR = { web: "web", native: "native", ui: "ui" };

export function createWatcher({ comp, emit = () => {}, log = () => {}, interval = 4000 } = {}) {
  const applied = new Map(); // targetId -> { target, sessions, handlesByMod, pids }
  let timer = null;
  let running = false;
  let ticks = 0;

  async function reapply(target, mods) {
    const entry = { target, sessions: {}, handlesByMod: new Map(), pids: new Set(target.pids || [target.pid]) };
    for (const mod of mods) {
      if (mod.active === false) continue;
      try {
        for (const part of mod.parts || []) {
          const name = ADAPTER_FOR[part.kind];
          if (name && !entry.sessions[name]) entry.sessions[name] = await attach(name, target);
        }
        const { handles } = await comp.mods.applyMod(mod, { sessions: entry.sessions, backend: comp.backend });
        entry.handlesByMod.set(mod.id, handles);
      } catch (e) {
        log("reapply", mod.id, e?.message || e);
        // Safe start: a mod that fails to apply is disabled so it can't keep
        // breaking its app on every launch.
        await comp.mods.toggle(mod.id, false).catch(() => {});
        emit({ type: "mod.disabled", modId: mod.id, targetId: target.id, reason: e?.message || "failed to apply" });
      }
    }
    applied.set(target.id, entry);
    emit({ type: "mods.reapplied", targetId: target.id, count: entry.handlesByMod.size });
  }

  async function attach(name, target) {
    const adapter = comp.adapters.get?.(name);
    if (!adapter) throw new RpcError(`No ${name} adapter`);
    const probe = await adapter.probe(target);
    if (!probe.ok) throw new RpcError(probe.reason || `can't attach ${name}`);
    return adapter.attach(target);
  }

  async function cleanup(targetId) {
    const entry = applied.get(targetId);
    if (!entry) return;
    applied.delete(targetId);
    for (const [modId, handles] of entry.handlesByMod) {
      const mod = await comp.mods.get(modId).catch(() => null);
      if (mod) await comp.mods.revertMod(mod, { sessions: entry.sessions, handles, backend: comp.backend }).catch(() => {});
    }
    for (const s of Object.values(entry.sessions)) { try { await s.detach?.(); } catch {} }
    emit({ type: "mods.cleanedUp", targetId });
  }

  async function tick() {
    ticks++;
    const saved = await comp.mods.list().catch(() => []);
    if (!saved.length && !applied.size) return; // the cheap path: nothing to do
    const byApp = new Map();
    for (const m of saved) {
      const key = m.match?.id || m.match?.name;
      if (!key) continue;
      (byApp.get(key) || byApp.set(key, []).get(key)).push(m);
    }
    const targets = await comp.targets.list().catch(() => []);
    const live = new Map(targets.map((t) => [t.id, t]));

    // started: a target with saved mods that we aren't tracking yet
    for (const t of targets) {
      const mods = byApp.get(t.id) || byApp.get(t.name);
      if (mods && mods.length && !applied.has(t.id)) await reapply(t, mods);
    }
    // exited: a tracked target that's no longer live
    for (const id of [...applied.keys()]) if (!live.has(id)) await cleanup(id);
  }

  function start() {
    if (timer) return;
    const loop = async () => {
      if (running) return;
      running = true;
      try { await tick(); } catch (e) { log("watcher", e?.message || e); }
      finally { running = false; }
    };
    timer = setInterval(loop, interval);
    timer.unref?.();
    return loop(); // run once immediately
  }

  async function stop() {
    if (timer) { clearInterval(timer); timer = null; }
    for (const id of [...applied.keys()]) await cleanup(id).catch(() => {});
  }

  return { start, stop, tick, get tracked() { return applied.size; }, get ticks() { return ticks; } };
}
