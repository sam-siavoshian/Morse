// The Morse service: one daemon per user. JSON-RPC 2.0 over the local socket,
// newline-delimited, with notifications pushed to subscribers. It owns the
// sessions, the process watcher, the settings and the doctor. The CLI and the
// desktop shell are both thin clients of the methods here.
//
// Notifications: session.event · session.closed · mods.changed · settings.changed ·
// target.changed · account.changed · ui.overlay (an overlay part for the shell to draw or remove)
// · ui.click (the person clicked an element of one, and what it did)
// · self.state (what the person's changes to Morse itself add: src/adapters/self)
// · feature.notify (a feature's ctx.notify, only to connections that subscribed
// with { showsNotes: true }; with none, the service shows it itself: feature-notes.js).
// ui.adjust: the person dragged a part or set a countdown's length (saved into
// the live preview, or the saved mod).

import { paths } from "../shared/paths.js";
import { listen } from "./transport.js";
import { createPeer } from "./jsonrpc.js";
import { realComposition, self } from "./compose.js";
import { createSettings } from "./settings.js";
import { createCredits } from "../billing/credits.js";
import { createAccount, accountCredits, accountMethods } from "../account/index.js";
import { modelList, DEFAULT_MODEL, MARGIN, CREDIT_USD } from "../agent/models.js";
import { createSessionManager } from "./sessions.js";
import { createIdeas } from "./ideas.js";
import { createWatcher } from "./watcher.js";
import { createFeatureNotes } from "./feature-notes.js";
import { osNotify } from "./os-notify.js";
import { createAttachments } from "./attach.js";
import { createAside } from "./aside.js";
import { doctor as runDoctor } from "./doctor.js";
import { RpcError, RPC } from "./errors.js";
import { noopTelemetry, appFacts } from "../telemetry/index.js";
import { VALUE_SETTINGS } from "../telemetry/schema.js";
import { VERSION } from "./version.js";
import { vault, grants } from "../keys/index.js";
import { VaultError } from "../keys/vault.js";
import { PROVIDERS, providerByName } from "../keys/providers.js";

export { VERSION };

const str = (p, k, { optional = false } = {}) => {
  const v = p?.[k];
  if (v == null && optional) return undefined;
  if (typeof v !== "string" || !v) throw new RpcError(`${k} is required (a string)`, RPC.invalidParams);
  return v;
};
const bool = (p, k) => {
  if (typeof p?.[k] !== "boolean") throw new RpcError(`${k} is required (true or false)`, RPC.invalidParams);
  return p[k];
};
const withTimeout = (p, ms, what, log) => {
  let t;
  return Promise.race([p, new Promise((r) => { t = setTimeout(() => { log("shutdown", `${what} took over ${ms} ms; going on`); r(); }, ms); })]).finally(() => clearTimeout(t));
};

export async function createService({
  composition = null,
  socketPath = paths.socket,
  workRoot = paths.work,
  settings = createSettings(),
  credits = createCredits(),        // the ledger on this computer, used while signed out
  // The Morse account: signed in, runs on Morse's models are charged to it, and
  // with MORSE_CLOUD_URL set they run through Morse's server (runners/cloud.js).
  account = createAccount(),
  log = () => {},
  watchInterval = 4000,
  sweepInterval = 60_000,
  sessionIdleMs,
  startedAt = Date.now(),
  telemetry = noopTelemetry(),   // src/telemetry; startDaemon passes the real one
  ideas = null,                  // src/service/ideas.js; made here from the account when not given
  // What `shutdown` does once it has answered: the daemon (index.js) stops and
  // exits; in-process (tests, the shell's MORSE_FAKE) it just stops.
  onShutdown = null,
  showNote = null,               // the system notification for ctx.notify when no app shows it (os-notify.js); tests pass a fake
} = {}) {
  const comp = composition || (await realComposition({ settings, log }));
  // Runs on Morse's models are charged to the account when signed in, to the
  // ledger on this computer otherwise. Decided here, and only here.
  const ledger = accountCredits({ account, local: credits });
  const subscribers = new Set();
  // The connections that show feature notifications themselves (the Morse app).
  const noteShowers = new Set();
  const connections = new Set();
  let listener = null;
  let sweeper = null;

  function broadcast(method, params) {
    for (const peer of subscribers) { try { peer.notify(method, params); } catch {} }
  }

  // To the Morse app itself (not a command line that listens). True when it's open.
  function toApp(method, params) {
    for (const peer of noteShowers) { try { peer.notify(method, params); } catch {} }
    return noteShowers.size > 0;
  }
  // To the person: by the Morse app when it's open, else by the system.
  const tell = (note) => { if (!toApp("feature.notify", note)) Promise.resolve((showNote || osNotify)(note)).catch((e) => log("notes", e?.message || e)); };
  const aside = createAside({ emit: toApp });
  const attachments = createAttachments({
    comp, log, aside: (what, fn) => aside.during(what, fn),
    onOverlay: (payload) => broadcast("ui.overlay", payload),
    onClick: (event) => broadcast("ui.click", event),
  });
  // Changes to Morse itself: what they add, drawn by the shell (self.state).
  const selfSurface = comp.selfSurface || self.surface;
  const selfOn = async () => (await settings.resolved().catch(() => ({}))).selfChanges !== false;
  const selfState = async () => ({ ...selfSurface.state(), on: await selfOn() });
  const offSelf = selfSurface.on(() => { selfState().then((st) => broadcast("self.state", st), () => {}); });
  const watcher = createWatcher({ comp, attachments, log, interval: watchInterval, emit: (event) => broadcast("mods.changed", event), tell, selfTarget: self.target, selfOn });
  const sessions = createSessionManager({
    comp, settings, credits: ledger, account, log, workRoot, watcher, attachments, idleMs: sessionIdleMs, telemetry,
    emit: (sessionId, event) => broadcast("session.event", { sessionId, event }),
    notify: broadcast,
  });

  // The ideas the bar's empty box types, written by Morse's server for the app in front.
  const ideaSource = ideas || createIdeas({ account, log, file: paths.ideas });
  const builtIn = async (target) => (await comp.mods.forTarget(target).catch(() => [])).map((m) => m?.title).filter((t) => typeof t === "string" && t);

  // ctx.notify from features: to the Morse app when it's open, else to the system.
  const featureNotes = typeof comp.backend?.notifications === "function" ? createFeatureNotes({
    backend: comp.backend, log: (m) => log("notes", m), ...(showNote && { show: showNote }),
    emit: (note) => toApp("feature.notify", note),
  }) : null;

  const modsChanged = (type, modId) => { watcher.invalidate(); watcher.kick(); broadcast("mods.changed", { type, modId }); };
  const session = (p) => sessions.get(str(p, "sessionId"));

  const methods = {
    async status() {
      const s = await settings.resolved();
      return {
        version: VERSION, pid: process.pid,
        uptimeMs: Date.now() - startedAt,
        sessions: sessions.count(),
        // Sessions in the middle of something: a request running, a question
        // waiting, or a change on the app not kept or undone yet. An update
        // waits while this is above 0.
        working: sessions.working(),
        hotkey: s.effectiveHotkey,
        model: s.model,
        watching: watcher.tracked,
        memoryMb: Math.round(process.memoryUsage().rss / 1e6),
      };
    },

    // Morse's models and the person's credits.
    "models.list": () => ({ models: modelList(), defaultModel: DEFAULT_MODEL, margin: MARGIN, creditUsd: CREDIT_USD }),
    "credits.get": () => ledger.get(),

    // The Morse account (sign in by email code) and paying for credits.
    ...accountMethods({ account, credits: ledger, broadcast: (m, p) => broadcast(m, p), log, telemetry }),

    "targets.frontmost": async () => { const t = await comp.targets.frontmost(); return self.owns(t) ? self.target() : t; },
    // Morse first: it always runs, and it is an app Morse can change too.
    "targets.list": async () => self.list(await comp.targets.list()),
    // The apps the overlay offers to switch to (each with a window on screen), Morse first.
    "targets.windowed": async () => self.list(await (comp.targets.windowed ? comp.targets.windowed() : comp.targets.list())),

    async "session.open"(p) {
      const opened = await sessions.open({ pid: p.pid, reuse: p.reuse === true });
      // The bar is opening (only the bar reuses sessions): its first ideas start now.
      if (p.reuse === true) ideaSource.warm(opened.target, { built: (opened.mods || []).map((m) => m?.title).filter(Boolean) })?.catch?.(() => {});
      return opened;
    },
    "session.resume": (p) => sessions.resume(str(p, "sessionId")),
    "session.request": (p) => session(p).request(p),
    "session.cancel": (p) => session(p).cancel(),
    "session.answer": (p) => session(p).answer(p),
    "session.keep": (p) => session(p).keep(p),
    "session.undo": (p) => session(p).undo(),
    "session.show": (p) => session(p).show({ ...(p?.modId != null && { modId: p.modId }) }),
    "session.close": (p) => sessions.close(str(p, "sessionId")),
    "session.list": () => sessions.list(),
    // The first ideas, while the bar's session is still opening: for the app the
    // shell read in front (its name and path, from the host), never waiting on
    // the server. { ideas: [text], source: "model" | "list" }.
    "ideas.peek": (p) => ideaSource.peek({
      name: typeof p?.name === "string" ? p.name.slice(0, 200) : "",
      path: typeof p?.path === "string" && p.path.length <= 4096 ? p.path : "",
    }),
    // Ideas for the empty box over this session's app: { ideas: [text], source: "model" | "list" }.
    async "ideas.get"(p) {
      const s = session(p);
      return ideaSource.get(s.target, { built: await builtIn(s.target) });
    },

    "mods.list": () => comp.mods.list(),
    async "mods.save"(p) {
      const mod = p.mod;
      if (!mod || typeof mod !== "object") throw new RpcError("mod is required", RPC.invalidParams);
      const m = await comp.mods.save(mod);
      modsChanged("saved", m.id);
      return m;
    },
    async "mods.toggle"(p) { const m = await comp.mods.setActive(str(p, "id"), bool(p, "active")); modsChanged("toggled", m.id); return m; },
    // Removing a kept change takes all of it away: its parts come off the app
    // (the watcher reverts them), and the Morse Backend features it brought,
    // with their data, go too, unless another saved mod still uses them. The
    // bar's confirmation says so. Undo of a preview does the same
    // (sessions.js removeNewFeatures).
    async "mods.remove"(p) {
      const id = str(p, "id");
      const mod = await comp.mods.get(id).catch(() => null);
      const removedFeatures = [];
      await comp.mods.remove(id);
      modsChanged("removed", id);
      const features = (m) => (m?.parts || []).filter((x) => x?.kind === "backend" && x.feature).map((x) => x.feature);
      const mine = [...new Set(features(mod))];
      if (mine.length) {
        const rest = await comp.mods.list().catch(() => null);
        const used = new Set((rest || []).flatMap(features));
        for (const f of mine) {
          if (!rest || used.has(f)) continue; // can't tell, or still in use: keep it
          try { await comp.backend.removeFeature(f); removedFeatures.push(f); } catch (e) { log("remove feature", f, e?.message || e); }
        }
      }
      telemetry.capture("feature_removed", { ...(mod?.match ? appFacts(mod.match) : {}), scope: "change", backend_features_removed: removedFeatures.length });
      return { ok: true, removedFeatures };
    },
    "mods.export": (p) => comp.mods.export(str(p, "id")),
    async "mods.import"(p) {
      if (p.payload == null) throw new RpcError("payload is required (the exported mod)", RPC.invalidParams);
      const m = await comp.mods.import(p.payload);
      modsChanged("imported", m.id);
      return m;
    },

    "backend.status": () => comp.backend.status(),
    // The bearer token stays in the daemon; clients get where it runs.
    async "backend.start"() { const r = await comp.backend.ensureRunning(); return { url: r.url, mode: r.mode, port: r.port }; },
    async "backend.stop"() { await comp.backend.stop(); return { ok: true }; },
    "backend.features": () => comp.backend.features(),
    async "backend.removeFeature"(p) {
      await comp.backend.removeFeature(str(p, "id"));
      telemetry.capture("feature_removed", { scope: "server_feature", backend_features_removed: 1 });
      return { ok: true };
    },

    // What the changes to Morse itself add now (a shell that starts or
    // reconnects draws it), and a call from one of their pages in the Morse
    // window: to its own mod's Backend features only (src/adapters/self).
    "self.state": () => selfState(),
    async "self.bridge"(p) {
      const panel = str(p, "panel");
      const req = p?.req && typeof p.req === "object" && !Array.isArray(p.req) ? p.req : {};
      try { return await self.callPanel(selfSurface, panel, req, { backend: comp.backend }); }
      catch (e) { throw new RpcError(e?.message || String(e), e?.code === "gone" ? RPC.invalidParams : RPC.app); }
    },

    // Overlay parts on screen now (a shell that starts or reconnects draws them),
    // and a click on one of their elements, reported by the shell.
    "ui.overlays": () => attachments.overlays(),
    async "ui.click"(p) {
      const id = str(p, "id"), key = str(p, "key");
      try { return await attachments.click(id, key); }
      catch (e) { throw new RpcError(e?.message || String(e), e?.code === "gone" ? RPC.invalidParams : RPC.app); }
    },
    async "ui.bridge"(p) {
      const id = str(p, "id");
      const req = p?.req && typeof p.req === "object" ? p.req : {};
      try { return await attachments.bridge(id, req); }
      catch (e) { throw new RpcError(e?.message || String(e), e?.code === "gone" ? RPC.invalidParams : RPC.app); }
    },

    // The person dragged a part (offset from its anchor's spot) or set a
    // countdown's length. It changes on screen, then in whatever owns it: the
    // live preview (so Keep saves it) or the saved feature on disk.
    async "ui.adjust"(p) {
      const id = str(p, "id");
      const change = {};
      if (p?.offset !== undefined) {
        const o = p.offset;
        const num = (v) => typeof v === "number" && Number.isFinite(v) && Math.abs(v) <= 20000;
        if (!o || typeof o !== "object" || !num(o.x) || !num(o.y)) throw new RpcError("offset must be { x, y } numbers", RPC.invalidParams);
        change.offset = { x: o.x, y: o.y };
      }
      if (p?.timer !== undefined) {
        const t = p.timer;
        if (!t || typeof t !== "object" || typeof t.key !== "string" || !t.key || t.key.length > 200 || !Number.isInteger(t.seconds) || t.seconds < 1 || t.seconds > 86400) {
          throw new RpcError("timer must be { key, seconds } with seconds from 1 to 86400", RPC.invalidParams);
        }
        change.timer = { key: t.key, seconds: t.seconds };
      }
      if (!change.offset && !change.timer) throw new RpcError("Give an offset or a timer", RPC.invalidParams);
      let made;
      try { made = await attachments.adjust(id, change); }
      catch (e) { throw new RpcError(e?.message || String(e), e?.code === "gone" ? RPC.invalidParams : RPC.app); }
      const kept = (await sessions.amendOverlay(id, made)) || (await watcher.amendOverlay(id, made));
      return { ok: true, saved: kept };
    },

    // The person's saved keys, for the Morse window's Keys page. Values go in
    // and never come back out: list shows a name, a label and the last 4 characters.
    async "keys.list"() {
      const v = vault();
      const [keys, protection, all, deployed] = await Promise.all([
        v.list(), v.protection(), grants.all(), comp.backend.features().catch(() => []),
      ]);
      const titles = new Map((deployed || []).map((f) => [f?.id || f, f?.title || f?.id || f]));
      const usedBy = (name) => Object.keys(all).filter((id) => (all[id]?.secrets || []).includes(name)).sort()
        .map((id) => ({ id, title: titles.get(id) || id }));
      return {
        protection: protection || (process.platform === "linux" && !process.env.DBUS_SESSION_BUS_ADDRESS ? "file" : "keychain"),
        keys: keys.map((k) => ({ ...k, usedBy: usedBy(k.name) })),
        providers: PROVIDERS.map(({ id, label, name, hint }) => ({ id, label, name, ...(hint && { hint }) })),
      };
    },
    async "keys.set"(p) {
      const name = str(p, "name");
      if (typeof p?.value !== "string") throw new RpcError("value must be a string", RPC.invalidParams);
      const provider = p.provider == null ? null : str(p, "provider");
      let r;
      try { r = await vault().set(name, p.value, { provider }); }
      catch (e) { throw new RpcError(e instanceof VaultError ? e.message : "Morse couldn't save that key.", e?.code === "invalid" ? RPC.invalidParams : RPC.app); }
      await comp.backend.refreshKeys?.().catch(() => {});
      broadcast("keys.changed", {});
      telemetry.capture("key_saved", { created: r.created, known_service: !!providerByName(r.name) });
      return { ok: true, name: r.name };
    },
    async "keys.remove"(p) {
      const name = str(p, "name").toLowerCase();
      const lost = await grants.dropKey(name);
      try { await vault().remove(name); }
      catch (e) { throw new RpcError(e instanceof VaultError ? e.message : "Morse couldn't remove that key.", RPC.app); }
      // revoke: if the server can't take the new set it is stopped, so no feature keeps the key.
      const sent = await comp.backend.refreshKeys?.({ revoke: true }).catch((e) => ({ error: e?.message || String(e) }));
      if (sent?.unconfirmed || sent?.error) log("keys.remove: the Morse Backend couldn't be told", sent.error || "unconfirmed");
      broadcast("keys.changed", {});
      const deployed = await comp.backend.features().catch(() => []);
      const titles = new Map((deployed || []).map((f) => [f?.id || f, f?.title || f?.id || f]));
      return { ok: true, revoked: lost.map((id) => titles.get(id) || id) };
    },

    // The app is recording its own windows (src/telemetry/replay.js): this
    // service's reports say which recording they belong to.
    "telemetry.session": (p) => { telemetry.setSession?.(typeof p?.id === "string" ? p.id : null); return { ok: true }; },

    "settings.get": () => settings.resolved(),
    async "settings.set"(p) {
      const before = await settings.load().catch(() => ({}));
      const next = await settings.set(p);
      // The switch applies at once: off, and this change is the last thing
      // that isn't sent. Each other change reports which setting it was (and
      // the value only for the model, the runner and the switch).
      telemetry.setEnabled(next.telemetry !== false);
      for (const key of Object.keys(p || {})) {
        if (!(key in next) || before[key] === next[key]) continue;
        telemetry.capture("settings_changed", { setting: key, ...(VALUE_SETTINGS.has(key) && { value: next[key] }) });
      }
      broadcast("settings.changed", next);
      // "Changes to Morse" switched: the watcher puts them on or takes them off now.
      if ("selfChanges" in (p || {}) && before.selfChanges !== next.selfChanges) {
        watcher.invalidate(); watcher.kick();
        broadcast("self.state", await selfState());
      }
      return next;
    },

    doctor: () => runDoctor({ comp, settings }),

    // Stop this service: the desktop app asks before an update installs, and
    // when it finds a service of another version running. `ifIdle` refuses
    // (RPC.busy) while a session is working, so an update never cuts a request
    // short. `reason: "update"` also stops the Morse Backend, whose server is
    // part of this version's files (the new service starts it again when a
    // feature needs it). The reply goes out before the service stops.
    shutdown(p = {}) {
      if (p.ifIdle === true && sessions.working() > 0) throw new RpcError("Morse is working on a request", RPC.busy);
      const reason = typeof p.reason === "string" ? p.reason.slice(0, 40) : "asked";
      log("shutdown requested", reason);
      setTimeout(async () => {
        if (reason === "update") await withTimeout(Promise.resolve(comp.backend?.stop?.()).catch((e) => log("backend stop", e?.message || e)), 8000, "stopping the Morse Backend", log);
        if (onShutdown) onShutdown(reason); else stop().catch((e) => log("shutdown", e?.message || e));
      }, 20).unref?.();
      return { ok: true, version: VERSION };
    },

    // showsNotes: this connection shows feature notifications itself (the Morse app).
    subscribe(p, _msg, ctx) {
      subscribers.add(ctx.peer);
      if (p?.showsNotes === true && ctx.peer) noteShowers.add(ctx.peer);
      return { ok: true };
    },
    // The bar is out of the way of what Morse is about to type or click.
    "bar.ready": (p) => ({ ok: aside.ready(str(p, "id")) }),
    unsubscribe(_p, _msg, ctx) { subscribers.delete(ctx.peer); noteShowers.delete(ctx.peer); return { ok: true }; },
  };

  function onConnection(sock) {
    connections.add(sock);
    const ctx = { peer: null };
    const bound = Object.fromEntries(Object.entries(methods).map(([k, fn]) => [k, (params, msg) => fn(params, msg, ctx)]));
    const peer = createPeer({
      send: (line) => { if (!sock.destroyed) sock.write(line); },
      methods: bound,
      onError: (e) => log("conn", e?.message || e),
      onProtocolError: (e) => { log("conn", e?.message || e); sock.destroy(); },
    });
    ctx.peer = peer;
    sock.on("data", (d) => peer.feed(d));
    sock.on("close", () => { connections.delete(sock); subscribers.delete(peer); noteShowers.delete(peer); peer.close(); });
    sock.on("error", () => {});
  }

  async function start() {
    listener = await listen(socketPath, onConnection, { log, privateDir: paths.home });
    watcher.start();
    featureNotes?.start();
    sweeper = setInterval(() => sessions.sweep().catch((e) => log("sweep", e?.message || e)), sweepInterval);
    sweeper.unref?.();
    // Still signed in from last time: the usage reports go under the account.
    account?.status?.().then((s) => { if (s?.signedIn && s.userId) telemetry.identify?.(s.userId); return methods["account.status"]?.(); }).catch(() => {});
    log("service up", socketPath);
    return { socketPath };
  }

  // Clean shutdown: stop taking connections, revert every unsaved preview and
  // every applied mod, detach every adapter session, close the socket. Each
  // step is bounded so a wedged adapter can't keep the daemon from exiting.
  let stopping = null;
  function stop() {
    stopping ??= (async () => {
      clearInterval(sweeper);
      offSelf();
      await featureNotes?.stop();
      await withTimeout(sessions.closeAll(), 8000, "closing sessions", log);
      await withTimeout(watcher.stop(), 8000, "reverting mods", log);
      await withTimeout(Promise.resolve(ideaSource.flush?.()).catch(() => {}), 2000, "keeping the ideas", log);
      for (const s of connections) { try { s.destroy(); } catch {} }
      connections.clear(); subscribers.clear(); noteShowers.clear();
      if (listener) await listener.close();
      log("service down");
    })();
    return stopping;
  }

  return {
    start, stop, methods, sessions, watcher, attachments, settings, comp, broadcast, socketPath,
    // Call a method in-process, the way a connection would.
    call(method, params = {}, ctx = { peer: null }) {
      const fn = Object.hasOwn(methods, method) ? methods[method] : null;
      if (!fn) throw new RpcError(`Unknown method: ${method}`, RPC.methodNotFound);
      return fn(params, { method }, ctx);
    },
  };
}
