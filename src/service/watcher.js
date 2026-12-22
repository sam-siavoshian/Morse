// The process watcher: saved mods come back whenever their app runs.
//
// Each pass reconciles every running instance of an app that has saved mods
// (two windows of the same browser started separately are two instances, each
// its own process tree) against what is applied to it: a mod that is on and safe and not applied is applied; a mod
// that was turned off, removed or changed is reverted. A kept mod is handed over
// by its session (adopt), so it is applied once, not twice.
//
// Safe start: a mod that fails to apply is turned off; an app that exits within
// crashWindowMs of a mod being applied counts as a crash for that mod, and the
// mods module turns it off after two.
//
// Idle cost: with no saved mods, a pass reads the mod list from memory and
// stops. With saved mods, a pass is one process listing; the full target list
// (which reads executables) is rebuilt only when the set of running
// executables changes, and a new instance of a known app costs one fromPid.

import { isSystemProcess } from "../targets/discover.js";
import { partIndexOf } from "../mods/apply.js";
import { adapterForPart } from "../mods/schema.js";
import { partsForTarget } from "../mods/match.js";
import { amendOverlayPart } from "../adapters/ui/overlay.js";

// Morse itself (selfTarget(), src/targets/self.js) is reconciled every pass,
// like the system target: it always runs. Its saved changes are on only while
// selfOn() says so (the "Changes to Morse" switch in Morse's menu), so a change
// that spoiled Morse's own pages can always be turned off from the menu, which
// no page draws.
export function createWatcher({ comp, attachments, emit = () => {}, tell = () => {}, log = () => {}, interval = 4000, crashWindowMs = 20_000, retryMs = 60_000, platform = process.platform, selfTarget = null, selfOn = async () => true } = {}) {
  const tracked = new Map();   // "<targetId>:<instance pid>" -> { target, sessions: {name: Promise<lease>}, applied: Map<modId, { tx, sessions, key, at }>, unreachable }
  let timer = null;
  let modsCache = null;
  let lastKey = null;
  let lastTargets = [];
  let ticks = 0;
  let chain = Promise.resolve();  // passes and adopts run one at a time

  const LOST_MAX = 3;

  const serial = (fn) => { const p = chain.then(fn, fn); chain = p.catch(() => {}); return p; };
  const partsKey = (mod) => JSON.stringify(mod.parts || []);
  const keyOf = (t) => `${t.id}:${t.pid}`;
  // Renderer / content / GPU helpers are part of an instance, never one.
  const HELPER = /\s(--type=|-contentproc\b|--?utility-sub-type=)/;
  const argv0 = (p) => p.exe || String(p.cmd || "").trim().split(/\s+/)[0];
  const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; } };
  const sessionOf = new Map();  // pid -> whether it is in this desktop session (a pid's display doesn't change)
  const inSession = (pid) => {
    if (typeof comp.targets.sameSession !== "function") return true;
    if (!sessionOf.has(pid)) { let v = true; try { v = comp.targets.sameSession(pid) !== false; } catch {} sessionOf.set(pid, v); if (sessionOf.size > 4096) sessionOf.delete(sessionOf.keys().next().value); }
    return sessionOf.get(pid);
  };

  async function wantedMods() {
    modsCache ??= await comp.mods.list().catch((e) => { log("watcher: mods", e?.message || e); return []; });
    const safe = modsCache.filter((m) => comp.mods.isSafeToApply(m));
    const self = selfTarget?.();
    if (!self || (await Promise.resolve(selfOn()).catch(() => true)) !== false) return safe;
    return safe.filter((m) => !comp.mods.matches(m, self));
  }

  // An app the person started the usual way, with no way in for an adapter
  // that needs one (a browser with no debugging port): when they allowed Morse
  // to reopen it for a change they then kept (mod.reopen), it is reopened once,
  // as they started it plus that, and the mod applied to the new process. One
  // try per instance; a failed reopen leaves the app running as it was.
  async function reopen(entry, adapter, probe) {
    entry.reopened = true;
    const before = keyOf(entry.target);
    let next;
    try { next = await comp.targets.relaunch(entry.target, probe.relaunch, { ready: async (t) => (await adapter.probe(t)).ok }); }
    catch (e) { next = e?.data?.target || null; if (next) rekey(entry, before, next); throw e; }
    rekey(entry, before, next);
    emit({ type: "app.reopened", targetId: next.id, pid: next.pid });
    return next;
  }
  function rekey(entry, before, next) {
    tracked.delete(before);
    entry.target = next;
    tracked.set(keyOf(next), entry);
  }

  function sessionFor(entry, name, { mayReopen = false } = {}) {
    if (!entry.sessions[name]) {
      entry.sessions[name] = (async () => {
        const adapter = comp.adapters.get(name);
        if (!adapter) throw new Error(`no ${name} adapter`);
        let probe = await adapter.probe(entry.target);
        if (!probe.ok && probe.needsRelaunch && probe.relaunch && mayReopen && !entry.reopened) {
          log("watcher: reopening", entry.target.name, "so a kept change can come back");
          await reopen(entry, adapter, probe);
          probe = await adapter.probe(entry.target);
        }
        if (!probe.ok) throw new Error(probe.reason || `can't reach this app through ${name}`);
        const lease = await attachments.acquire(entry.target, name);   // shared with sessions on this app
        // Detached by itself (the app closed its end, the connection dropped):
        // the next pass drops it, with what was applied through it (dropDead).
        const off = lease.session.on?.("detached", () => entry.dead.add(lease.session));
        return { session: lease.session, release: () => { if (typeof off === "function") off(); return lease.release(); } };
      })();
      entry.sessions[name].catch(() => { delete entry.sessions[name]; });
    }
    return entry.sessions[name];
  }

  function modSlice(mod, target) {
    if (!Array.isArray(mod?.targets) || !mod.targets.length) return mod;
    const parts = partsForTarget(mod, target);
    return { ...mod, parts };
  }

  async function sessionsFor(entry, mod) {
    const out = {};
    const slice = modSlice(mod, entry.target);
    for (const p of slice.parts || []) {
      const adapter = adapterForPart(p);
      if (adapter && !out[adapter]) {
        out[adapter] = (await sessionFor(entry, adapter, { mayReopen: mod.reopen === true })).session;
      }
    }
    return out;
  }

  // What a kept mod's native code reports as errors (a body that throws), in
  // the service log: a kept mod that stopped working after a restart is
  // otherwise silent. A few lines per mod and instance, not a flood.
  function logNativeErrors(native, modId, tx) {
    if (typeof native?.on !== "function") return null;
    const ids = new Set((tx?.parts || []).filter((p) => p.adapter === "native").map((p) => p.handle?.id));
    let n = 0;
    return native.on("mod", (e) => {
      if (e?.level !== "error" || (e.id && !ids.has(e.id)) || ++n > 20) return;
      log("watcher:", modId, "native error:", String(e.message || "").slice(0, 300));
    });
  }

  // A page reaches another feature's server only when a part on it names that one.
  // A feature kept before that was so may put the name together itself, and would do
  // nothing without a word: the person hears it, once for each feature.
  const told = new Set(); // mod ids
  function tellRefused(web, mod) {
    if (typeof web?.on !== "function") return null;
    return web.on("refused", (e) => {
      if (e?.mod !== mod.id || told.has(mod.id)) return;
      told.add(mod.id);
      log("watcher:", mod.id, "may not use the server of", e.feature, "which its js doesn't name");
      const title = mod.title || "One of your features";
      tell({ featureName: title, title: `${title} needs a small change`, body: "It uses another feature's data in a way Morse no longer allows. Ask Morse to fix it.", at: Date.now() });
    });
  }

  async function revertOne(entry, modId) {
    const rec = entry.applied.get(modId);
    entry.applied.delete(modId);
    if (!rec) return;
    try { rec.off?.(); } catch {}
    const r = await comp.mods.revert(rec.tx, rec.sessions).catch((e) => ({ ok: false, failures: [e?.message] }));
    if (!r.ok) log("watcher: revert", modId, JSON.stringify(r.failures));
    emit({ type: "mod.reverted", modId, targetId: entry.target.id });
  }

  async function detachAll(entry) {
    for (const p of Object.values(entry.sessions)) {
      try { await (await p).release(); } catch {}
    }
    entry.sessions = {};
  }

  // The connection went while a mod went on, or right after: it may be the mod.
  // It counts as a crash if the app dies of it (exited, from entry.lost), waits
  // retryMs before the next try, and is turned off once it happened LOST_MAX times.
  async function lostWith(entry, modId, at) {
    entry.lost.set(modId, at);
    entry.unreachable.set(modId, Date.now());
    const n = (entry.losses.get(modId) || 0) + 1;
    entry.losses.set(modId, n);
    if (n < LOST_MAX) return;
    entry.losses.delete(modId);
    await comp.mods.setActive(modId, false).catch(() => {});
    modsCache = null;
    emit({ type: "mod.disabled", modId, targetId: entry.target.id, reason: `${entry.target.name} dropped its connection to Morse each time this went on` });
  }

  // An adapter session that detached while its app still runs took what was
  // applied through it along: forget both, so the mods go on again through a
  // new one.
  async function dropDead(entry) {
    if (!entry.dead.size) return;
    const dead = new Set(entry.dead);
    entry.dead.clear();
    for (const [id, rec] of [...entry.applied]) {
      if (!Object.values(rec.sessions).some((s) => dead.has(s))) continue;
      log("watcher: lost", id, "the connection to", entry.target.name, "closed");
      await revertOne(entry, id);
      if (Date.now() - rec.at < crashWindowMs) await lostWith(entry, id, rec.at);
      else entry.losses.delete(id);
    }
    for (const [name, p] of Object.entries(entry.sessions)) {
      const lease = await p.catch(() => null);
      if (!lease || !dead.has(lease.session)) continue;
      if (entry.sessions[name] === p) delete entry.sessions[name];
      try { await lease.release(); } catch {}
    }
  }

  // Put one mod on. `before` runs once, when the app is reached and the mod is
  // about to go on (keep: the preview comes off then).
  async function applyOne(entry, mod, { recheck, before }) {
    let sessions;
    try { sessions = await sessionsFor(entry, mod); }
    catch (e) {
      // Couldn't reach the app (yet): not the mod's fault. Try again later.
      entry.unreachable.set(mod.id, Date.now());
      log("watcher: attach", mod.id, e?.message || e);
      return;
    }
    entry.unreachable.delete(mod.id);
    if (recheck && !(await stillWanted(mod))) return;
    await before?.();
    const target = entry.target;
    const offRefused = tellRefused(sessions.web, mod); // before it goes on: its first line may ask
    try {
      const tx = await comp.mods.apply(modSlice(mod, target), sessions, comp.backend.forMods);
      const offNative = logNativeErrors(sessions.native, mod.id, tx);
      entry.lost.delete(mod.id);
      entry.applied.set(mod.id, { tx, sessions, key: partsKey(mod), at: Date.now(), off: () => { offRefused?.(); offNative?.(); } });
      emit({ type: "mod.applied", modId: mod.id, targetId: target.id });
    } catch (e) {
      offRefused?.();
      log("watcher: apply", mod.id, e?.message || e);
      if (Object.values(sessions).some((s) => entry.dead.has(s))) {
        // The connection went, which may not be the mod's doing: later, through a new one.
        await dropDead(entry);
        await lostWith(entry, mod.id, Date.now());
        return;
      }
      // Safe start: a mod that can't apply is turned off rather than retried forever.
      await comp.mods.setActive(mod.id, false).catch(() => {});
      modsCache = null;
      emit({ type: "mod.disabled", modId: mod.id, targetId: target.id, reason: e?.message || "it couldn't be applied" });
    }
  }

  // Make what is applied to this running target match `wanted`.
  // adopting: { id, before }, the mod a session is handing over.
  async function reconcile(target, wanted, { recheck = false, adopting = null } = {}) {
    let entry = tracked.get(keyOf(target));
    if (!entry) { entry = { target, sessions: {}, applied: new Map(), unreachable: new Map(), dead: new Set(), lost: new Map(), losses: new Map() }; tracked.set(keyOf(target), entry); }
    entry.target = target;
    await dropDead(entry);
    // A pass got to the handed-over mod first, on top of its preview: again, without it.
    if (adopting?.before && entry.applied.has(adopting.id)) await revertOne(entry, adopting.id);
    const want = new Map(wanted.map((m) => [m.id, m]));
    for (const [id, rec] of [...entry.applied]) if (!want.has(id) || want.get(id) && rec.key !== partsKey(want.get(id))) await revertOne(entry, id);
    for (const mod of wanted) {
      if (entry.applied.has(mod.id)) continue;
      if (Date.now() - (entry.unreachable.get(mod.id) || 0) < retryMs) continue;
      await applyOne(entry, mod, { recheck, before: adopting?.id === mod.id ? adopting.before : undefined });
    }
    // Nothing applied: let the adapter sessions go, but remember what couldn't
    // be reached so the next pass doesn't probe it again right away.
    if (!entry.applied.size) { await detachAll(entry); if (!entry.unreachable.size) tracked.delete(keyOf(entry.target)); }
    return entry;
  }

  // The app went away: count a quick death as a crash of what was just applied.
  async function exited(entry) {
    tracked.delete(keyOf(entry.target));
    const now = Date.now();
    // What was on it, and what went with a connection that closed just before it did.
    const last = new Map([...entry.lost].map(([id, at]) => [id, { at }]));
    for (const [id, rec] of entry.applied) last.set(id, rec);
    for (const [modId, rec] of last) {
      if (now - rec.at < crashWindowMs) {
        const m = await comp.mods.noteCrash(modId).catch(() => null);
        modsCache = null;
        if (m && !comp.mods.isSafeToApply(m)) emit({ type: "mod.disabled", modId, targetId: entry.target.id, reason: `${entry.target.name} closed right after this mod was applied, twice` });
      } else if (rec.at) await comp.mods.noteClean(modId).catch(() => {});
    }
    await detachAll(entry);
    emit({ type: "mods.cleanedUp", targetId: entry.target.id });
  }

  // A mod turned off, removed or changed comes off every instance it is on,
  // without waiting for a process listing (slow on Windows).
  async function dropUnwanted(wanted) {
    const byId = new Map(wanted.map((m) => [m.id, m]));
    for (const entry of [...tracked.values()]) {
      for (const [id, rec] of [...entry.applied]) if (!byId.has(id) || rec.key !== partsKey(byId.get(id))) await revertOne(entry, id);
    }
  }
  // Is this mod, as it is now, still wanted? A pass that started before a
  // change asks before it applies, so it can't bring back a mod just turned off.
  async function stillWanted(mod) {
    const m = (await wantedMods()).find((x) => x.id === mod.id);
    return !!m && partsKey(m) === partsKey(mod);
  }

  async function pass() {
    ticks++;
    const t0 = Date.now();
    const wanted = await wantedMods();
    if (!wanted.length && !tracked.size) return;
    await dropUnwanted(wanted);
    const tp = Date.now();
    const procs = await comp.targets.processes().catch(() => []);
    const processesMs = Date.now() - tp;
    let listMs = 0;
    const live = new Set(procs.map((p) => p.pid));
    // Trust the listing; ask the OS directly only when the listing came back empty (it failed).
    const gone = (pid) => (procs.length ? !live.has(pid) : !alive(pid));
    for (const entry of [...tracked.values()]) {
      if (entry.target.kind === "system" || entry.target.kind === "morse") continue;
      if (gone(entry.target.pid)) await exited(entry);
    }

    // Morse's own changes: its look, its pages, its bar and menu (src/adapters/self).
    const self = selfTarget?.();
    if (self) {
      const selfMods = wanted.filter((m) => comp.mods.matches(m, self));
      if (selfMods.length || tracked.get(keyOf(self))) await reconcile(self, selfMods, { recheck: true });
    }

    // Reconcile system-scoped mods (global hotkeys, OS scripting, audio/MIDI
    // pipelines that do not belong to one single app window).
    const systemMods = wanted.filter((m) => m.scope === "system");
    const systemTarget = { id: "system", name: "System", kind: "system", pid: process.pid, platform };
    const systemTracked = tracked.get(keyOf(systemTarget));
    if (systemMods.length || systemTracked) {
      await reconcile(systemTarget, systemMods, { recheck: true });
    }

    // OS plumbing isn't an app instance. On Windows this matters for cost: each
    // pass's own PowerShell and its console host come and go, and counted as
    // apps they changed the key every pass, so every pass re-listed (and
    // re-classified) everything, slow enough there that a mod toggled off took
    // longer than 10s to come off the page.
    // Only this desktop session's apps: on Linux a process showing on another
    // X display (another seat, a remote or virtual session) isn't the person's
    // app in front of them, so a kept mod is not injected into it.
    const mains = procs.filter((p) => !HELPER.test(p.cmd || "") && !(p.exe && isSystemProcess(p.exe, platform, p)) && inSession(p.pid));
    // Re-list (the costly step) when the set of running executables changes,
    // or when an app with saved mods gains or loses a main process: a new
    // instance of it started. Every saved mod counts, on or off: turning one
    // off and on again changes no running app, so it doesn't re-list (16 s
    // on the Windows runner, so a mod turned back on took that long).
    // The apps with saved mods are worked out once per pass, not once per
    // process: with hundreds of processes and many mods this ran every pass,
    // on the service's event loop, ahead of everything else (157 ms at 500 mods).
    const saved = modsCache || [];
    const keyFor = (apps) => {
      const watchedPids = new Set(apps.filter((a) => saved.some((m) => comp.mods.matches(m, a))).flatMap((a) => a.pids || []));
      const watchedExes = new Set(procs.filter((p) => watchedPids.has(p.pid)).map(argv0));
      return [...new Set(mains.map(argv0))].sort().join("\n") + "|" + mains.filter((p) => watchedExes.has(argv0(p))).length;
    };
    if (keyFor(lastTargets) !== lastKey) {
      const tl = Date.now();
      lastTargets = await comp.targets.list().catch(() => []);
      listMs = Date.now() - tl;
      lastKey = keyFor(lastTargets);
    }

    // Every pid some tracked instance already covers.
    const covered = new Set([...tracked.values()].flatMap((e) => e.target.pids || [e.target.pid]));
    for (const app of lastTargets) {
      if (app.kind === "morse") continue; // reconciled above
      const mine = wanted.filter((m) => comp.mods.matches(m, app));
      const known = [...tracked.values()].filter((e) => e.target.id === app.id);
      if (!mine.length && !known.length) continue;
      for (const e of known) await reconcile(e.target, mine, { recheck: true });
      if (!mine.length) continue;
      // Instances not tracked yet: a main process of this app (same
      // executable, or in the app's pid list) whose parent isn't one too.
      const group = mains.filter((p) => (app.pids || [app.pid]).includes(p.pid) || (app.exe && argv0(p) === app.exe));
      const inGroup = new Set(group.map((p) => p.pid));
      for (const p of group) {
        if (covered.has(p.pid) || inGroup.has(p.ppid)) continue;
        // fromPid, not the list entry: the list's pids cover every instance.
        const inst = await comp.targets.fromPid(p.pid).catch(() => null);
        if (!inst || inst.id !== app.id) continue;
        for (const pid of inst.pids || [inst.pid]) covered.add(pid);
        await reconcile(inst, mine.filter((m) => comp.mods.matches(m, inst)), { recheck: true });
      }
    }
    const ms = Date.now() - t0;
    if (ms > 2000) log("watcher: slow pass", ms, "ms; listing processes", processesMs, "ms, apps", listMs, "ms");
  }

  // At most one pass waits to start: the timer, kick() and tick() share it,
  // so passes slower than the interval don't pile up behind each other.
  let queued = null;
  const nextPass = () => (queued ??= serial(() => { queued = null; return pass(); }));

  return {
    start() {
      if (timer) return;
      const loop = () => nextPass().catch((e) => log("watcher", e?.message || e));
      timer = setInterval(loop, interval);
      timer.unref?.();
      return loop();
    },
    // After mods changed: take off what is no longer wanted now, even while a
    // pass is running, then run a pass without waiting for the timer.
    kick() {
      wantedMods().then(dropUnwanted).catch((e) => log("watcher", e?.message || e));
      return nextPass().catch((e) => log("watcher", e?.message || e));
    },
    tick() { return nextPass(); },
    invalidate() { modsCache = null; },
    // A session kept a mod for a running target: apply it here and own it.
    // Resolves true when it is applied. before(): run once the app is reached,
    // right before the mod goes on (the session takes its preview down then).
    adopt(target, mod, { before } = {}) {
      return serial(async () => {
        modsCache = null;
        const wanted = (await wantedMods()).filter((m) => comp.mods.matches(m, target));
        if (!wanted.some((m) => m.id === mod.id)) wanted.push(mod);
        const entry = await reconcile(target, wanted, { adopting: { id: mod.id, before } });
        return !!entry.applied.get(mod.id);
      });
    },
    async stop() {
      if (timer) { clearInterval(timer); timer = null; }
      await serial(async () => {
        for (const entry of [...tracked.values()]) {
          for (const id of [...entry.applied.keys()]) await revertOne(entry, id);
          await detachAll(entry);
        }
        tracked.clear();
      });
    },
    // The person moved a saved feature's part on screen, or set its countdown:
    // the change is written into the saved mod, and this record takes the new
    // parts as its own, so the next pass doesn't take the feature down and
    // put it back (which would also restart its timers).
    amendOverlay(overlayId, change) {
      return serial(async () => {
        for (const entry of tracked.values()) {
          for (const [modId, rec] of entry.applied) {
            const index = partIndexOf(rec.tx, "ui", overlayId);
            if (index < 0) continue;
            const saved = await comp.mods.amendPart(modId, index, (part) => (part?.overlay ? { ...part, overlay: amendOverlayPart(part.overlay, change) } : part));
            if (!saved) return false;
            rec.key = partsKey(saved);
            modsCache = null;
            emit({ type: "mod.changed", modId, targetId: entry.target.id });
            return true;
          }
        }
        return false;
      });
    },
    // Where a saved feature is applied now: its transaction and the adapter
    // sessions it runs in (one instance of the app is enough to point at it).
    applied(modId) {
      for (const entry of tracked.values()) {
        const rec = entry.applied.get(modId);
        if (rec) return { tx: rec.tx, sessions: rec.sessions };
      }
      return null;
    },
    get tracked() { return tracked.size; },
    get ticks() { return ticks; },
    // The mods applied to an app, over all its instances.
    appliedTo(targetId) { return [...new Set([...tracked.values()].filter((e) => e.target.id === targetId).flatMap((e) => [...e.applied.keys()]))]; },
    instances() { return [...tracked.values()].map((e) => ({ id: e.target.id, pid: e.target.pid, mods: [...e.applied.keys()] })); },
  };
}
