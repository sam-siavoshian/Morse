// compose.js — the one place src/service meets the other areas.
//
// Each wrapper below turns one area's real exports into the small shape the
// daemon uses. Nothing else in src/service imports src/targets, src/rea,
// src/adapters, src/mods, src/agent or src/backend. Tests build the same shape
// from fakes, or wrap a real module with these same functions.
//
// The shape (every method may be async):
//
//   targets   frontmost() / fromPid(pid) -> TargetContext, or throw RpcError{ data: { hint } }
//             list() -> TargetContext[]
//             processes() -> [{ pid, ppid, exe, cmd }]   one cheap process listing
//             relaunch(target, { exe, args }, { ready(t) }) -> the new TargetContext
//   rea       ensureRea() -> { ok, version?, reason? }
//             loadDossier(target) -> Dossier|null
//             buildDossier(target, { signal }) -> Dossier   (signal: the session closed)
//   adapters  get(name) -> { probe(target) -> { ok, reason, needsRelaunch?, relaunch? },
//                            attach(target) -> AdapterSession }
//   mods      list() get(id) forTarget(target) matches(mod, target) isSafeToApply(mod)
//             create({ target, request, title, parts }) -> Mod (unsaved)
//             save(mod) setActive(id, on) remove(id) export(id)->string import(payload)
//             apply(mod, sessions, backend) -> tx      (throws when any part fails)
//             revert(tx, sessions) -> { ok, failures }
//             noteCrash(id) -> Mod   noteClean(id)
//             amendPart(id, index, fn) -> Mod|null   (a part changed in place, saved)
//   agent     runAgent({ request, attachments?, deps, signal, model? }) -> AgentRun,
//             returned at once: an async iterable of events (ready, progress, tool,
//             preview, saved, done, error, exit; setup failures arrive as error)
//             plus cancel(). One run per request; src/agent keeps the
//             conversation in <deps.workspace>.agent.json. deps is built by
//             sessions.js agentDeps(): sessionId, workspace, target, dossier,
//             sessions {web, native, ui}, mods {list, preview, revert, save},
//             backend, ask({ question, choices }).
//   backend   ensureRunning() status() stop() deployFeature(dir) removeFeature(id) features()
//             call(feature, path, init) -> { status, body }   logs(feature)
//             forMods: the { ensureRunning, deployFeature(idOrDir) } a mod's backend part needs

import path from "node:path";
import { paths } from "../shared/paths.js";
import { promises as fs, readFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { RpcError, RPC } from "./errors.js";
import { grants, redactKeys } from "../keys/index.js";
import { createAudio, audioGrants } from "../audio/index.js";
import { selfTarget, isSelfTarget, isMorseProcess } from "../targets/self.js";
import { surface as selfSurface, callPanel } from "../adapters/self/index.js";
import { VERSION } from "./version.js";

// ---------------------------------------------------------------- Morse itself
// Morse is an app Morse can change (src/targets/self.js, src/adapters/self).
// It is listed first among the apps, whether or not a window of it is open (it
// always runs), and one of its own processes (the Morse window, the host, this
// service) opens as Morse itself, never as an app of its own. Whatever the
// composition: the service and its sessions ask here, the targets area never
// lists Morse.
export const self = {
  target: () => selfTarget({ version: VERSION }),
  is: isSelfTarget,
  owns: (t) => isSelfTarget(t) || (!!t && isMorseProcess({ pid: t.pid, exe: t.exe })),
  /** Morse first, then every other app, Morse's own processes left out. */
  list: (apps) => [self.target(), ...(Array.isArray(apps) ? apps : []).filter((a) => !self.owns(a))],
  /** The running service's surface (a composition may bring its own: comp.selfSurface). */
  surface: selfSurface,
  /** A Morse window page's call through its bridge (src/adapters/self callPanel). */
  callPanel,
  /** What Morse knows about itself, in the dossier's shape: REA doesn't read Morse. */
  dossier: (target) => ({
    target: { id: target.id, name: target.name, version: target.version },
    createdAt: new Date().toISOString(),
    summary: "Morse itself: the app that changes other apps. Its pages (the bar over apps and the Morse window) are Morse's own web pages; self parts change their look and add pages, bar buttons and menu items. Its processes stay as shipped.",
    components: [{ type: "morse", version: target.version }],
    js: null, native: null, evidence: [], limits: ["REA doesn't read Morse: Morse describes itself"],
  }),
};

// ---------------------------------------------------------------- targets
// The real functions answer a miss with { error, hint }; the daemon throws it
// so the overlay can say why (e.g. "install xdotool").
// With { worker }, the calls run in that thread (targets/worker.js), so a
// slow listing doesn't freeze the service; realComposition passes one.
export function wrapTargets(m, { worker = null } = {}) {
  const must = (r) => {
    if (r && !r.error) return r;
    throw new RpcError(r?.error || "Couldn't find that app", RPC.app, r?.hint ? { hint: r.hint } : undefined);
  };
  const host = m.createHost();
  const direct = {
    list: () => m.list(),
    windowed: () => (m.windowed ? m.windowed() : m.list()),
    fromPid: (pid) => m.fromPid(pid),
    frontmost: () => m.frontmost(),
    processes: () => host.process.listProcesses(),
  };
  const call = (op, ...args) => (worker ? worker.call(op, args, () => direct[op](...args)) : direct[op](...args));
  return {
    frontmost: async () => must(await call("frontmost")),
    fromPid: async (pid) => must(await call("fromPid", pid)),
    list: async () => call("list"),
    windowed: async () => call("windowed"),
    processes: async () => call("processes"),
    // Whether a process still runs (one of another user still counts as running).
    alive: (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; } },
    // Whether a process belongs to this desktop session (the watcher applies
    // kept mods only there): on Linux, the X display it shows on.
    sameSession: (pid) => sameDisplay(pid),
    relaunch: (target, spec, opts) => relaunch(target, spec, { ...opts, fromPid: async (pid) => must(await m.fromPid(pid)) }),
  };
}

// A thread that runs a module's calls for this one: call(op, args, direct)
// resolves with the thread's answer. If the thread can't start or dies, the
// calls waiting on it, and later ones once it has failed 3 times, run
// direct() here instead, as they would without a thread. The thread keeps the
// process up only while a call waits on it.
export function threadCalls(url, { Worker: W = null, log = () => {} } = {}) {
  let w = null, failures = 0, seq = 0;
  const pending = new Map(); // id -> { resolve, reject, direct }
  const idle = () => { if (w && !pending.size) w.unref(); };
  const failed = (e) => {
    const was = w; w = null; failures++;
    if (was) was.terminate().catch(() => {});
    log("targets thread", e?.message || e);
    const waiting = [...pending.values()]; pending.clear();
    for (const p of waiting) Promise.resolve().then(p.direct).then(p.resolve, p.reject);
  };
  const start = async () => {
    const Worker = W || (await import("node:worker_threads")).Worker;
    const t = new Worker(url);
    t.on("message", ({ id, ok, value, error }) => {
      const p = pending.get(id);
      if (!p) return;
      pending.delete(id);
      if (ok) p.resolve(value); else p.reject(new Error(error));
      idle();
    });
    t.on("error", (e) => { if (w === t) failed(e); });
    t.on("exit", (code) => { if (w === t) failed(new Error(`stopped (${code})`)); });
    return t;
  };
  let starting = null;
  return {
    async call(op, args, direct) {
      if (failures >= 3) return direct();
      if (!w) {
        try { w = await (starting ??= start()); } catch (e) { failures++; log("targets thread", e?.message || e); return direct(); }
        finally { starting = null; }
      }
      const id = ++seq;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject, direct });
        w.ref();
        w.postMessage({ id, op, args });
      });
    },
    async stop() { const t = w; w = null; if (t) await t.terminate().catch(() => {}); },
  };
}

// On Linux, false when the process shows on another X display than Morse's
// own; true when either has none, or elsewhere.
export function sameDisplay(pid, { platform = process.platform, env = process.env, read = (f) => readFileSync(f, "utf8") } = {}) {
  if (platform !== "linux" || !env.DISPLAY) return true;
  let theirs;
  try { theirs = read(`/proc/${pid}/environ`).split("\0").find((l) => l.startsWith("DISPLAY="))?.slice(8); } catch { return true; }
  if (!theirs) return true;
  const norm = (d) => String(d).replace(/^(localhost|127\.0\.0\.1|unix)(?=:)/, "").replace(/\.\d+$/, "");
  return norm(theirs) === norm(env.DISPLAY);
}

// Ask the app to quit, as closing its window would. On Windows SIGTERM is a
// hard kill; taskkill without /F asks the app to close instead (a program
// with no window can't be asked, and is left running).
export function askToQuit(pid) {
  if (process.platform === "win32") spawn("taskkill", ["/PID", String(pid)], { stdio: "ignore", windowsHide: true }).on("error", () => {});
  else { try { process.kill(pid, "SIGTERM"); } catch {} }
}

// Close a running app and start it again with new arguments (the web
// adapter's one-time offer). Waits for the old process to go and for the new
// one to be `ready`. The app's files are never touched.
// pollMs: how often each wait looks again (tests shorten it).
export async function relaunch(target, { exe, args = [] } = {}, { ready = async () => true, fromPid, closeMs = 10_000, helpersMs = 5_000, upMs = 20_000, pollMs = 150, log = () => {}, close = askToQuit } = {}) {
  if (!exe) throw new RpcError("Morse doesn't know how to reopen this app", RPC.unsupported);
  const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; } };
  const until = async (ms, fn) => {
    const end = Date.now() + ms;
    for (;;) {
      let v = null;
      try { v = await fn(); } catch {}
      if (v) return v;
      if (Date.now() > end) return null;
      await new Promise((r) => setTimeout(r, pollMs));
    }
  };
  close(target.pid);
  if (!(await until(closeMs, () => !alive(target.pid)))) throw new RpcError(`${target.name} didn't close. Close it yourself, then ask again.`, RPC.app);
  // Its helper processes (a browser's network service, GPU, renderers) can
  // outlive the main one for a moment, still holding the profile's files. A
  // new instance started then shares the profile with them: on Windows its
  // network service fails, restarts, and the page it was opened with never
  // loads (the tab keeps its address and has no document). Give them a few
  // seconds to go; one still there after that (or a pid reused) doesn't stop the reopen.
  const helpers = (target.pids || []).filter((p) => p !== target.pid);
  if (helpers.length && !(await until(helpersMs, () => !helpers.some(alive)))) log("relaunch", `helpers still running: ${helpers.filter(alive).join(" ")}`);
  const child = spawn(exe, args, { detached: true, stdio: "ignore" });
  child.on("error", (e) => log("relaunch", e?.message || e));
  child.unref();
  const next = await until(upMs, async () => {
    if (!child.pid) return null;
    const t = await fromPid(child.pid);
    return (await ready(t)) ? t : null;
  });
  if (next) return next;
  // It didn't work. Never leave the person without their app: when the new
  // process is gone, open the app again as it was (its own arguments, without
  // Morse's port). Either way the error carries the process now running, so
  // the session follows it instead of the one Morse closed.
  const running = child.pid && alive(child.pid);
  let current = running ? await fromPid(child.pid).catch(() => null) : null;
  if (!running) {
    const plain = args.filter((a) => !/^--remote-debugging-port=/.test(a));
    const again = spawn(exe, plain, { detached: true, stdio: "ignore" });
    again.on("error", (e) => log("relaunch", e?.message || e));
    again.unref();
    current = await until(upMs, async () => (again.pid && alive(again.pid) ? fromPid(again.pid) : null));
  }
  throw new RpcError(running
    ? `${target.name} reopened, but Morse still can't reach it.`
    : `${target.name} didn't start with a debugging port, so Morse opened it again as it was. Try the ui or native tools.`,
  RPC.unsupported, current ? { target: current } : undefined);
}

// ---------------------------------------------------------------- rea
export function wrapRea(m) {
  return {
    async ensureRea() {
      const r = await m.ensureRea();
      return { ok: !!r.available, version: r.version || undefined, reason: r.available ? undefined : (r.diagnostics?.[0] || "REA is not available") };
    },
    loadDossier: (target) => m.loadDossier(target),
    buildDossier: (target, { signal } = {}) => m.buildDossier(target, { signal }),
  };
}

// ---------------------------------------------------------------- adapters
// With `audio` (src/audio): a web page's morse.audio(...) reaches it for the
// target the session is attached to, and hearing stops when a feature's part
// goes (its grant is released), when the page's session detaches, or when the
// app goes away.
export function wrapAdapters(m, { audio = null } = {}) {
  if (!audio) return { get: (name) => m.adapters[name] || null };
  const web = m.adapters.web && {
    ...m.adapters.web,
    async attach(target, opts = {}) {
      const s = await m.adapters.web.attach(target, {
        ...opts,
        audio: ({ featureId, body }) => audio.control(target, featureId, body),
        onRelease: (featureId) => audio.stopFeature(target, featureId),
      });
      s.on?.("detached", () => audio.stopTarget(target));
      const detach = s.detach?.bind(s);
      if (detach) s.detach = async (...a) => { audio.stopTarget(target); return detach(...a); };
      return s;
    },
  };
  return { get: (name) => (name === "web" && web ? web : m.adapters[name] || null) };
}

// ---------------------------------------------------------------- mods

// Whether a feature already here is the one a file carries: every file the
// file carries is here and the same (the Backend adds its own, like a lockfile).
export function sameFeature(here, incoming) {
  const text = (v) => (typeof v === "string" ? v : v?.base64 != null ? `b64:${v.base64}` : null);
  return Object.entries(incoming).every(([rel, body]) => rel in here && text(here[rel]) === text(body));
}

// The Backend's feature files for exports, and the folder an imported
// change's server parts wait in (~/.morse/imports/<mod id>/<feature id>).
export function featureStore(backend, { root }) {
  const safe = (x) => /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(String(x));
  return {
    read: (id) => backend.featureFiles(id),
    async stage(modId, id, files) {
      if (!safe(modId) || !safe(id)) throw new Error("bad id");
      return backend.stageFeature(path.join(root, modId, id), files);
    },
    async unstage(modId) { if (safe(modId)) await fs.rm(path.join(root, modId), { recursive: true, force: true }); },
  };
}
// features: the Morse Backend's feature files, for exports that carry them
// ({ read(id) -> files | null, stage(modId, id, files) -> dir, unstage(modId) }).
export function wrapMods(m, { store = m.createStore(), log = () => {}, features = null } = {}) {
  const bad = (msg) => new RpcError(msg, RPC.invalidParams);
  const must = async (id) => {
    const mod = await store.get(id);
    if (!mod) throw new RpcError(`No mod ${id}`, RPC.app);
    return mod;
  };
  const check = (mod) => {
    if (m.isV1(mod)) mod = m.migrateMod(mod);
    const v = m.validateMod(mod);
    if (!v.ok) throw bad(`That isn't a valid mod: ${[...v.errors, ...v.partErrors.map((p) => `part ${p.index}: ${p.errors.join(", ")}`)].join("; ")}`);
    return mod;
  };
  const list = async () => {
    const { mods, skipped } = await store.list();
    for (const s of skipped) log("mods: skipped unreadable", s.file, s.error);
    return mods;
  };
  return {
    list,
    get: (id) => store.get(id),
    matches: (mod, target) => m.modMatches(mod, target),
    forTarget: async (target) => m.modsForTarget(await list(), target),
    isSafeToApply: (mod) => m.isSafeToApply(mod),
    // scope, targets and routes travel with the mod (createMod keeps only valid shapes; validateMod checks them).
    create: ({ target, request, title, parts, scope, targets, routes, find }) => m.createMod({ request, title, parts, scope, targets, routes, find, match: m.matchFor(target), active: false }),
    save: (mod) => store.save(check(mod)),
    async setActive(id, on) {
      let mod = { ...(await must(id)), active: !!on };
      if (on) mod = m.clearSafeStart(mod);
      return store.save(mod);
    },
    async remove(id) { await must(id); await store.remove(id); await features?.unstage(id).catch(() => {}); },
    // One package: the change and the server part of each of its backend
    // features (its code, migrations and settings; never its stored data).
    async export(id) {
      const mod = await must(id);
      const carried = {};
      for (const p of mod.parts || []) {
        if (p?.kind !== "backend" || !p.feature || carried[p.feature] || !features) continue;
        const files = await features.read(p.feature).catch(() => null);
        if (files) carried[p.feature] = files;
      }
      return m.exportMod(mod, { features: carried });
    },
    // The server parts an export carries are kept aside, not deployed: the
    // change arrives off, and its backend part deploys them from there when
    // the person turns it on (applyBackendPart deploys part.dir).
    async import(payload) {
      const r = m.importMod(payload);
      if (!r.ok) throw bad(r.error);
      let mod = r.mod;
      const carried = Object.entries(r.features || {});
      if (carried.length && !features) throw bad("This change brings its own server part, and the Morse Backend isn't available to keep it.");
      for (const [fid, files] of carried) {
        const here = await features.read(fid).catch(() => null);
        if (here && !sameFeature(here, files)) throw bad(`This change brings its own server part "${fid}", and a different one with that name is already here, from another change. Remove that change first, or ask Morse to build this one.`);
      }
      const dirs = {};
      try { for (const [fid, files] of carried) dirs[fid] = await features.stage(mod.id, fid, files); }
      catch (e) { await features.unstage(mod.id).catch(() => {}); throw bad(`Couldn't keep this change's server part: ${e.message}`); }
      if (carried.length) mod = { ...mod, parts: mod.parts.map((p) => (p?.kind === "backend" && dirs[p.feature] ? { ...p, dir: dirs[p.feature] } : p)) };
      const saved = await store.save(mod);
      return r.missing?.length ? { ...saved, missingFeatures: r.missing } : saved;
    },
    // live(): throws once nobody waits for it any more (Stop); asked before each part.
    async apply(mod, sessions, backend, { sessionsByTarget = null, live } = {}) {
      const tx = await m.applyMod(mod, sessions, { backend, live, ...(sessionsByTarget && { sessionsByTarget }) });
      if (!tx.ok) { live?.(); throw new RpcError(tx.error || "Couldn't apply the change", RPC.app); }
      return tx;
    },
    revert: (tx, sessions) => m.revertTransaction(tx, sessions),
    // One part of a saved mod changed in place (the person moved it on screen):
    // fn(part) -> the new part. Checked like any save. null when it's gone.
    async amendPart(id, index, fn) {
      const mod = await store.get(id);
      if (!mod || !Array.isArray(mod.parts) || !mod.parts[index]) return null;
      const parts = mod.parts.map((p, i) => (i === index ? fn(p) : p));
      return store.save(check({ ...mod, parts }));
    },
        async noteCrash(id) { const mod = await store.get(id); return mod ? store.save(m.recordCrash(mod)) : null; },
    async noteClean(id) { const mod = await store.get(id); return mod ? store.save(m.recordClean(mod)) : null; },
  };
}

// ---------------------------------------------------------------- backend
// settings: the service settings; backendMode picks docker / a Node process, or
// turns the backend off.
export function wrapBackend(m, { settings = null } = {}) {
  const mode = async () => (settings ? (await settings.resolved()).backendMode : "auto");
  const ensureRunning = async () => {
    const want = await mode();
    if (want === "off") throw new RpcError("The Morse Backend is turned off in Settings.", RPC.unsupported);
    return m.ensureRunning(want === "docker" ? { mode: "docker" } : want === "node" ? { mode: "process", docker: false } : {});
  };
  const deployFeature = async (dir) => {
    await ensureRunning();
    const r = await m.deployFeature(dir);
    if (!r.ok) throw new RpcError(`The feature wasn't deployed: ${(r.errors || ["invalid feature"]).join("; ")}`, RPC.app);
    return r;
  };
  return {
    ensureRunning,
    status: () => m.status(),
    stop: () => m.stop(),
    deployFeature,
    setSecrets: (values) => (typeof m.setSecrets === "function" ? m.setSecrets(values) : { changed: false }),
    // Saved keys or what a feature may use changed: a running server gets the new set now.
    refreshKeys: (opts) => (typeof m.refreshKeys === "function" ? m.refreshKeys(opts) : { sent: false }),
    removeFeature: async (id) => {
      await ensureRunning();
      const r = await m.removeFeature(id);
      // A removed feature keeps nothing it was allowed.
      // revoke: a server that can't take the new set is stopped, so it holds nothing.
      if (await grants.dropFeature(id)) await m.refreshKeys?.({ revoke: true }).catch(() => {});
      await audioGrants.dropFeature(id).catch(() => {});
      return r;
    },
    features: async () => ((await m.status()).running ? m.listFeatures() : []),
    // ctx.notify from features: { next, notes } or null when no server runs (feature-notes.js).
    notifications: (opts) => (typeof m.notifications === "function" ? m.notifications(opts) : null),
    // What Morse's models read back from a feature never holds a saved key.
    logs: async (feature) => { await ensureRunning(); return redactKeys(await m.logs(feature)); },
    // A feature's stored data can hold what the person typed, never a saved key.
    db: async (args) => { await ensureRunning(); return redactKeys(await m.db(args)); },
    // A feature's backups: list, make, restore (code and data as they were).
    backups: async (args) => { await ensureRunning(); return m.backups(args); },
    // The manager answers { ok, status, headers (a plain object), body (already
    // parsed: JSON, text, or a note for binary) }; the agent gets status,
    // content type and body. A fetch Response (an older manager) is read too.
    async call(feature, path, { method = "GET", body, headers = {} } = {}) {
      await ensureRunning();
      const init = { method, headers: { ...headers } };
      if (body !== undefined) {
        init.body = typeof body === "string" ? body : JSON.stringify(body);
        if (typeof body !== "string") init.headers["content-type"] ||= "application/json";
      }
      const res = await m.call(feature, path, init);
      if (typeof res?.headers?.get === "function" && typeof res.text === "function") {
        const type = res.headers.get("content-type") || "";
        const text = await res.text();
        let parsed = text;
        if (/json/.test(type)) { try { parsed = JSON.parse(text); } catch {} }
        return redactKeys({ ok: res.ok ?? res.status < 400, status: res.status, contentType: type, body: parsed });
      }
      const h = Object.fromEntries(Object.entries(res?.headers || {}).map(([k, v]) => [k.toLowerCase(), v]));
      return redactKeys({ ok: res?.ok ?? res?.status < 400, status: res?.status, contentType: h["content-type"] || "", body: res?.body ?? null });
    },
    // A mod's backend part names a feature id. src/mods asks the manager to
    // deploy `part.dir || part.feature`; the manager only deploys folders, so an
    // id is accepted when that feature is already deployed.
    forMods: {
      ensureRunning,
      async deployFeature(idOrDir) {
        if (typeof idOrDir === "string" && await fs.stat(idOrDir).then((s) => s.isDirectory(), () => false)) return deployFeature(idOrDir);
        await ensureRunning();
        const have = await m.listFeatures();
        if (have.some((f) => (f.id || f) === idOrDir)) return { id: idOrDir };
        throw new Error(`the Morse Backend has no feature "${idOrDir}"; deploy it first`);
      },
    },
  };
}

// ---------------------------------------------------------------- all of it
export async function realComposition({ settings = null, log = () => {} } = {}) {
  const [targets, rea, adapters, mods, agent, backend] = await Promise.all([
    import("../targets/index.js"), import("../rea/index.js"), import("../adapters/index.js"),
    import("../mods/index.js"), import("../agent/index.js"), import("../backend/index.js"),
  ]);
  // Hearing an app for features allowed to (app_audio): chunks go to the
  // feature through the manager's own call, which sends the WAV as raw bytes.
  const audio = createAudio({ backend: { features: () => backend.listFeatures(), call: backend.call }, log });
  return {
    targets: wrapTargets(targets, { worker: threadCalls(new URL("../targets/worker.js", import.meta.url), { log }) }),
    rea: wrapRea(rea),
    adapters: wrapAdapters(adapters, { audio }),
    audio,
    mods: wrapMods(mods, { log, features: featureStore(backend, { root: paths.imports }) }),
    agent: { runAgent: agent.runAgent },
    backend: wrapBackend(backend, { settings }),
  };
}
