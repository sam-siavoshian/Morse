// The web adapter: a write path into the renderers of a Chromium-family
// program that is ALREADY RUNNING — a browser (Chrome, Edge, Brave…), an
// Electron or CEF app, WebView2 on Windows. It reaches every page the program
// shows, not only one: tabs, extra windows, <webview>s and the program's own
// internal pages (settings, new tab, history, downloads…), and it can act on
// the program as a whole (open, close, focus and move pages, size windows, set
// where downloads go…).
//
//   probe(target, opts)  -> { ok, reason, needsRelaunch?, relaunch? }
//   attach(target, opts) -> session
//   session:
//     inspect(query)          read a page (query.page picks which; default the
//                             page the person looks at). query.what "pages"
//                             lists every page and window; "program" runs a
//                             program action (see program.js)
//     apply(part, { mod }?) -> {handle}
//                             install a part; part.where picks the pages
//                             (pages.js): one page, a URL pattern, a window or
//                             all of them — including pages opened later. mod:
//                             { id, features, code }, the mod it belongs to, its
//                             Morse Backend features and the js of all its parts.
//                             A page reaches only those features, and the ones the
//                             js names, while the part is there
//     revert(handle)          a part's or a program action's handle
//     pages()                 { current, pages, windows }
//     program(action)         a program action -> { ok, handle?, ... }
//     detach()                reverts every part and action, leaves the
//                             program as found
//     on(event, fn)           "refused" { mod, feature }: a mod's part may have asked
//                             for a server it doesn't name; "detached",
//                             "navigated" {url, page}, "page-opened",
//                             "page-closed", "error"
//     grantBackend(feature, endpoint) -> release
//     grantProgram(actions)   -> { token, release }: the runtime program
//                             capability a saved feature's web part may use
//                             (morse.program, program-bridge.js). The token is
//                             injected into that part's kit code only; a web
//                             part that declares `program` also mints one on
//                             apply. revert / detach revoke it.
//
// The debugging transport (transport.js, discovery.js) is internal to this
// directory. The adapter holds one connection to the program and lets the
// program attach every page to it (pausing a new page until Morse has set it
// up), so a part scoped beyond one page is installed in a new tab before the
// tab's first script runs. A part is installed twice on each page: evaluated
// in the current document now, and registered for every new document, with a
// guard that checks the document's URL, so it survives reloads and
// navigations without the adapter racing the page.
//
// Tauri on macOS/Linux and other WebKit views have no Chromium debugging
// protocol; they are left to the native and ui adapters.

import { EventEmitter } from "node:events";
import { randomBytes } from "node:crypto";
import { BrowserConnection, targetInfo } from "./transport.js";
import { discoverEndpoint, versionAt } from "./discovery.js";
import { isFirefox, bidiStatusAt, attachBidi } from "./bidi.js";
import { runNowSource, onNewDocumentSource, offSource, DISPOSE_SOURCE } from "./kit.js";
import { createDocuments, sameApp } from "./documents.js";
import { createBackendBridge, granting, mayNotUse } from "./backend-bridge.js";
import { createProgramBridge, PROGRAM_ACTIONS } from "./program-bridge.js";
import { classify, writableUrl, normalizeWhere, reachesNewPages, matches, urlMatches, globsSource, screenCode, primaryTarget, resolvePageRef, PROTECTED_PAGE } from "./pages.js";
import { createProgram } from "./program.js";
import { createRecorder, pageEarlierRequests, earlierPatterns } from "./endpoints.js";
import { pageTheme } from "./theme.js";
import { Worker } from "node:worker_threads";
import { TOO_SLOW, SCAN_MAX } from "./regex-scan.js";
export { regexScan, TOO_SLOW } from "./regex-scan.js";

export { primaryTarget };
export const name = "web";

export function autoAttachFilter(includeWorkers = false) {
  return includeWorkers
    ? [
        { type: "page" }, { type: "webview" },
        { type: "service_worker" }, { type: "worker" }, { type: "shared_worker" },
        { type: "iframe" }, { type: "background_page" },
        { exclude: true },
      ]
    : [{ type: "page" }, { type: "webview" }, { exclude: true }];
}

const PAGE_TYPES = new Set(["page", "webview"]);
// Where no part ever runs (pages.js): the guard every registered part carries.
const BLOCK = PROTECTED_PAGE.source;
// What the browser says when the document some code was meant for is gone: the code didn't run.
const NOT_THERE = /uniqueContextId not found|Cannot find context/i;

// Whether this target has a Chromium renderer we could reach at all.
export function isChromium(target, platform = target?.platform || process.platform) {
  const kind = target?.kind;
  const types = (target?.runtimes || []).map(r => r?.type);
  if (["electron", "cef", "browser", "chromium"].includes(kind)) return true;
  if (types.some(t => ["electron", "chromium", "cef"].includes(t))) return true;
  // WebView2 (and Tauri, which uses it) only on Windows.
  if (platform === "win32" && (["webview", "webview2", "tauri"].includes(kind) || types.includes("webview2"))) return true;
  return false;
}

export async function probe(target, opts = {}) {
  if (isFirefox(target)) {
    const port = opts.endpoint?.port || 9222;
    const st = await bidiStatusAt(port, opts);
    if (st) return { ok: true, reason: `reachable via Firefox WebDriver BiDi on port ${port}` };
    return {
      ok: false,
      reason: "Firefox needs --remote-debugging-port for WebDriver BiDi",
      needsRelaunch: true,
      relaunch: { args: [`--remote-debugging-port=${port}`] },
    };
  }
  if (!isChromium(target)) return { ok: false, reason: "not a Chromium or Firefox browser (no renderer to reach)" };
  const ep = await discoverEndpoint(target, opts);
  if (ep.ok) return { ok: true, reason: `reachable via ${ep.how}` };
  // An Electron app running with a port nothing answers on turned it off in its
  // own code: reopening it again changes nothing. A copy of it can keep the port
  // (targets/shadow.js keepDebugSwitches); the original stays as it is.
  if (ep.portIgnored && isElectron(target)) {
    const app = target?.name || "This app";
    return {
      ok: false,
      reason: `${app} turns off the debugging port Morse opened it with, so Morse can't reach its pages that way.`,
      needsShadowRelaunch: true,
      shadowWarning: `Morse can open a copy of ${app} that keeps the port instead. The app on your computer isn't changed; macOS may ask once whether the copy can use ${app}'s saved passwords.`,
      relaunch: ep.relaunch,
    };
  }
  return { ok: false, reason: ep.reason, needsRelaunch: true, relaunch: ep.relaunch };
}

const isElectron = (target) => target?.kind === "electron" || (target?.runtimes || []).some((r) => r?.type === "electron");

const PAUSE_BUDGET_MS = 1500; // how long a new page may be held while Morse sets it up

// opts.endpoint: { port } or { wsUrl } skips discovery (tests).
// opts.backend:  default { url, token } (or a function returning it) for
//                morse.backend(); features still need grantBackend().
// opts.features: features allowed from the start.
// opts.pickPage: (pages, target) => page, to override which page is current.
// opts.scriptsSettleMs: how long a script search waits after turning the
//                debugger on, for the page's scripts to be listed (default
//                250; tests pass less).
// opts.closePollMs: how often closing a tab checks that it is gone (default
//                100; tests pass less).
export async function attach(target, opts = {}) {
  if (isFirefox(target) || opts.engine === "bidi") {
    return attachBidi(target, { endpoint: opts.endpoint || { port: 9222 }, fetchImpl: opts.fetchImpl, WebSocketImpl: opts.WebSocketImpl });
  }
  let ep = opts.endpoint || null;
  if (!ep) {
    ep = await discoverEndpoint(target, opts);
    if (!ep.ok) throw Object.assign(new Error(ep.reason), { needsRelaunch: true, relaunch: ep.relaunch });
  }
  const wsUrl = ep.wsUrl || (await versionAt(ep.port))?.wsUrl;
  if (!wsUrl) throw new Error(`no DevTools endpoint answers on 127.0.0.1:${ep.port}`);

  const conn = await BrowserConnection.connect(wsUrl, { timeoutMs: 8000 });
  const root = conn.root;
  const emitter = new EventEmitter();
  const emit = (ev, v) => { if (ev !== "error" || emitter.listenerCount("error")) emitter.emit(ev, v); };
  const pages = new Map();   // target id -> { id, info, session, docs, ready, engaged, bridge }
  const parts = new Map();   // part id -> { id, where, servers, bodies:[{id, body}], on: Map(page id -> [{ bodyId, identifier }]) }
  const leaving = new Set(); // parts being taken off: their cleanup() may still call
  const grants = new Map();  // shared by every page's backend bridge
  const hearing = new Map(); // so is this: feature -> the tabs that hear the app for it
  for (const f of opts.features || []) grants.set(f, { count: 1, endpoint: null });
  // The runtime program capability (program-bridge.js): a secret token per
  // granted web part -> { actions, opened tab ids }. Shared by every page's
  // program bridge (one program, one set of grants). A grant is minted when a
  // web part that declared `program` is applied, and revoked when it is removed.
  const programGrants = new Map();
  const limits = [];         // what this program's channel would not do
  const initial = new Set(); // pages open when Morse connected
  let current = null, gone = false, seq = 0;
  let autoAttach = false;    // whether the program hands Morse its pages itself
  // Waits on a page's state (its session, its setup), woken by the change
  // instead of polled; each ends at its time limit.
  const waiters = new Map(); // page id -> Set(check)
  const wake = id => { const w = waiters.get(id); if (w) for (const f of [...w]) f(); };
  const until = (id, test, ms) => test() ? Promise.resolve() : new Promise(resolve => {
    const set = waiters.get(id) || waiters.set(id, new Set()).get(id);
    const done = () => { clearTimeout(timer); set.delete(check); if (!set.size && waiters.get(id) === set) waiters.delete(id); resolve(); };
    const check = () => { if (test()) done(); };
    const timer = setTimeout(done, ms);
    set.add(check);
  });

  const ended = reason => {
    if (gone) return;
    gone = true;
    emitter.emit("detached", { reason });
    emitter.removeAllListeners();
  };
  const alive = () => { if (gone) throw new Error("the web adapter is detached"); };

  // ---- the page registry -------------------------------------------------------

  function upsert(raw) {
    const info = raw.targetId ? targetInfo(raw) : raw;
    if (!PAGE_TYPES.has(info.type)) return null;
    let p = pages.get(info.id);
    if (!p) { pages.set(info.id, p = { id: info.id, info, session: null, ready: null, engaged: null, bridge: null, progBridge: null }); emit("page-opened", { page: info.id, url: info.url }); }
    else p.info = { ...p.info, ...info };
    // Morse can connect before the program has opened any page (an app just
    // reopened with a debugging port answers before its first tab exists):
    // the first page that comes is the one the person looks at.
    if (!current && !gone) current = pickCurrent();
    return p;
  }
  function drop(id) {
    const p = pages.get(id);
    if (!p) return;
    pages.delete(id);
    for (const rec of parts.values()) rec.on.delete(id);
    emit("page-closed", { page: id });
    if (current === id) current = pickCurrent();
  }
  const pageList = () => [...pages.values()];
  const pickCurrent = () => {
    const infos = pageList().map(p => p.info);
    return primaryTarget(infos, { windowTitle: target?.window?.title })?.id
      || infos.find(i => classify(i).access === "write")?.id || null;
  };

  function setSession(p, s) {
    p.session = s;
    p.docs = createDocuments(s, { at: (doc, urls) => note(p, doc, urls) });
    wake(p.id);
    s.on("close", () => { if (p.session === s) { p.session = null; p.ready = p.engaged = null; p.bridge = null; p.progBridge = null; } });
    s.on("Page.frameNavigated", ({ frame }) => {
      if (!frame || frame.parentId) return;
      p.info = { ...p.info, url: frame.url };
      emit("navigated", { url: frame.url, page: p.id });
      // A document the browser didn't run new-document scripts for (a
      // window's empty first document replaced by a same-origin page): the
      // sources run the parts that aren't running there yet.
      for (const rec of parts.values()) for (const r of rec.on.get(p.id) || []) s.send("Runtime.evaluate", { expression: r.source }).catch(() => {});
    });
    s.on("Inspector.targetCrashed", () => emit("error", Object.assign(new Error("a page crashed"), { page: p.id })));
  }

  async function sessionFor(id) {
    const p = pages.get(id);
    if (!p) throw new Error(`no page ${id}`);
    if (autoAttach) await until(id, () => !!p.session, 1500); // the program attaches it on its own
    if (!p.session) setSession(p, await conn.attachToTarget(id));
    return p.session;
  }
  // Page and Runtime domains on (enough to read and evaluate).
  function ready(p) {
    return p.ready ??= (async () => {
      const s = await sessionFor(p.id);
      await Promise.all([s.send("Page.enable"), s.send("Runtime.enable"), p.docs.look()]);
      return s;
    })().catch(e => { p.ready = null; throw e; });
  }
  // Ready, plus the bridges a page a part goes on needs: the backend bridge
  // (morse.backend) and the program bridge (morse.program). Both route page
  // calls through Morse so the page holds no token and no privilege.
  function engage(p) {
    return p.engaged ??= (async () => {
      const s = await ready(p);
      const documents = p.docs; // whose calls these are
      const bridge = createBackendBridge(s, { endpoint: opts.backend || null, grants, hearing, documents, allow: (feature, who) => refusal(p, who, r => hasServer(r, feature), mayNotUse(feature)), onRefused: (feature, who) => missed(p, feature, who), audio: opts.audio || null, onRelease: opts.onRelease || (() => {}) });
      const progBridge = createProgramBridge(s, { grants: programGrants, program, documents, allow: (token, who) => refusal(p, who, r => r.programToken === token, "The feature with this capability isn't on this page.") });
      await Promise.all([bridge.install(), progBridge.install()]);
      p.bridge = bridge;
      p.progBridge = progBridge;
      return s;
    })().catch(e => { p.engaged = null; throw e; });
  }
  // Any script on a page can make these calls, so what it says of itself counts
  // for nothing. A document gets through only with a part on it that has the thing
  // it asks for: the document that made the call, whatever the tab shows by now.
  function refusal(p, { doc }, has, why) {
    if (doc.url && !writableUrl(doc.url)) return why;
    for (const rec of [...parts.values(), ...leaving]) if (has(rec) && rec.on.has(p.id) && doc.on.has(rec)) return null;
    return why;
  }
  // Asked for features that are on only, so what is remembered stays small.
  function hasServer(rec, feature) {
    if (!rec.servers.has(feature)) rec.servers.set(feature, namesServer(rec.code, feature));
    return rec.servers.get(feature);
  }
  // A feature that is on was refused where a part puts the name of a server together
  // itself, which Morse can't read: that part may have meant it (service/watcher.js).
  // A page can ask as fast as it likes, so each part's js is read once.
  function missed(p, feature, { doc }) {
    if (!grants.has(feature)) return;
    for (const rec of parts.values()) if (rec.mod && rec.on.has(p.id) && doc.on.has(rec) && (rec.builds ??= buildsNames(rec.code))) emit("refused", { mod: rec.mod, feature });
  }
  // Which parts ran in the page's document: noted when a part goes on the page, and at
  // each address of the document, since that is when Morse makes one run. A part stays
  // when the app moves on to another address by itself. Whether it really ran only the
  // page could say; one of the same site could have gone to that address anyway.
  function note(p, doc, urls, recs = parts.values()) {
    for (const rec of recs) if (rec.on.has(p.id) && !doc.on.has(rec) && (!rec.where?.url || urls.some(url => urlMatches(rec.where, url)))) doc.on.add(rec);
  }

  async function windowOf(id) {
    try { const r = await root.send("Browser.getWindowForTarget", { targetId: id }, { timeoutMs: 3000 }); return { windowId: r.windowId, bounds: r.bounds }; }
    catch { return null; }
  }
  // Resolves once the adapter has the page and has set it up (parts installed).
  async function waitForPage(id, ms = 4000) {
    if (autoAttach) await until(id, () => !!pages.get(id)?.setup, ms);
    if (!pages.has(id)) {
      const t = (await conn.listTargets().catch(() => [])).find(x => x.id === id);
      if (t) upsert(t);
    }
    await pages.get(id)?.setup;
    return pages.get(id) || null;
  }
  function pageByRef(ref) {
    if (ref == null || ref === "") {
      const p = current && pages.get(current);
      if (!p) throw new Error("this program shows no page right now; open one or name a page from the page list");
      return p;
    }
    const hit = resolvePageRef(ref, pageList().map(p => p.info));
    if (!hit) throw new Error(`no page "${ref}" in this program; list them with what:"pages"`);
    return pages.get(hit.id);
  }

  // A page the program attached on its own. One that is new (opened after
  // Morse connected) gets every part that reaches it before it runs on:
  //   - a page the program paused before its first document (a page opened by
  //     another page: window.open, a link) gets the parts for that document;
  //   - a page whose document already exists (opened by the program's own UI,
  //     where the channel attaches it late) gets them for every later document
  //     and, right away, in the one it has.
  // Pages Morse opens itself start blank, so they are always the first kind
  // (program.js navigates them once set up).
  async function onAttached({ sessionId, targetInfo: raw, waitingForDebugger }) {
    const s = conn.adopt(sessionId);
    const resume = () => waitingForDebugger && s.send("Runtime.runIfWaitingForDebugger").catch(() => {});
    const p = upsert(raw);
    if (!p || gone) { await resume(); s.detachTarget(); return; }
    if (p.session && p.session !== s) { await resume(); s.detachTarget(); return; }
    setSession(p, s);
    if (!waitingForDebugger && initial.has(p.id)) return;
    if (p.info.url && classify(p.info).access !== "write") { await resume(); return; }
    let finish;
    p.setup = new Promise(r => { finish = r; });
    wake(p.id);
    const work = (async () => {
      let win;
      for (const rec of parts.values()) {
        if (!reachesNewPages(rec.where)) continue;
        if (rec.where.window != null) { win ??= (await windowOf(p.id))?.windowId ?? null; if (win !== rec.where.window) continue; }
        await installOn(rec, p, { runNow: false, inDocument: true }).catch(e => emit("error", Object.assign(e, { page: p.id })));
      }
    })();
    // Some embedders (Electron) don't answer a paused page until it runs: the
    // page waits at most a moment, and setup then finishes in its document.
    // (the budget's timer is cleared once setup wins, so it doesn't keep the process up)
    let budget;
    await Promise.race([work, new Promise(r => { budget = setTimeout(r, PAUSE_BUDGET_MS); })]).finally(() => clearTimeout(budget));
    await resume();
    await work;
    finish();
  }

  // ---- parts ---------------------------------------------------------------------

  const guardFor = rec => ({ url: rec.where?.url ? globsSource(rec.where.url) : null, block: BLOCK });
  const evaluate = (s, expression, awaitPromise = false) => s.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise });

  // runNow: run in the current document now and report its errors (apply), if that is
  // still the app that was judged: `judged`, the address the tab showed then.
  // inDocument: run the guarded new-document source in the current document
  // too (a page just opened; errors land in the kit's status).
  async function installOn(rec, p, { runNow = false, judged = null, inDocument = false } = {}) {
    const s = await engage(p);
    const regs = rec.on.get(p.id) || [];
    rec.on.set(p.id, regs);
    const doc = p.docs.now();
    if (doc) note(p, doc, doc.shut ? doc.came : [doc.url, ...doc.before], [rec]);
    for (const { id, body } of rec.bodies) {
      const source = onNewDocumentSource(id, body, guardFor(rec), rec.programToken);
      const reg = await s.send("Page.addScriptToEvaluateOnNewDocument", { source });
      regs.push({ bodyId: id, identifier: reg.identifier, source });
      if (runNow) {
        // Before it runs: its first line may call. The address the tab shows says nothing of a page shut in a sandbox.
        const mine = d => !!d && writableUrl(d.url) && (!rec.where?.url || sameApp(judged, d.url));
        let now, inside = null; // inside: that document and no other. A page still loading has it in a moment
        for (let i = 0; mine(now = p.docs.now()) && !(inside = p.docs.inside(now.loader)) && i < 25; i++) await new Promise(r => setTimeout(r, 20));
        if (now) note(p, now, now.shut ? now.came : [now.url], [rec]);
        if (inside && !now.shut) now.on.add(rec);
        // Without it the tab went to another site, or is on its way: only the guarded source, which looks at the address there.
        const r = inside && await s.send("Runtime.evaluate", { expression: runNowSource(id, body, rec.programToken), returnByValue: true, awaitPromise: true, ...inside })
          .catch(e => { if (NOT_THERE.test(e?.message || "")) return null; throw e; });
        if (!r) { await evaluate(s, source).catch(() => {}); continue; }
        if (r.exceptionDetails) throw new Error(describeException(r.exceptionDetails));
        if (r.result?.value?.ok === false) throw new Error(`mod code threw${r.result.value.line ? ` at line ${r.result.value.line} of its js` : ""}: ${r.result.value.error}`);
      } else if (inDocument) await evaluate(s, source).catch(() => {});
    }
  }

  // What each applied part's code threw while running (the kit's status), on
  // every page it runs in: { errors: [{ part, page, url, count, errors:[{ message, line?, column? }] }] }.
  // A page that went away or can't be asked is skipped.
  async function partErrors() {
    const out = [];
    for (const rec of parts.values()) {
      for (const [pageId, regs] of rec.on) {
        const p = pages.get(pageId);
        if (!p?.session) continue;
        for (const bodyId of new Set(regs.map((r) => r.bodyId))) {
          const r = await evaluate(p.session, `globalThis.__morseKit ? globalThis.__morseKit.status(${JSON.stringify(bodyId)}) : null`).catch(() => null);
          const st = r?.result?.value;
          if (st && st.count > 0) out.push({ part: bodyId, page: pageId, url: p.info?.url || null, count: st.count, errors: Array.isArray(st.errors) ? st.errors : [] });
        }
      }
    }
    return { errors: out };
  }

  async function removePart(partId) {
    const rec = parts.get(partId);
    if (!rec) return;
    parts.delete(partId);
    leaving.add(rec);
    // Revoke this part's program grant: the token stops working at once, on
    // every page, whoever minted it (the adapter here, or apply.js via
    // grantProgram). Idempotent with any release the caller also holds.
    if (rec.programToken) programGrants.delete(rec.programToken);
    await Promise.all([...rec.on].map(async ([pageId, regs]) => {
      const s = pages.get(pageId)?.session;
      if (!s) return;
      for (const r of regs) {
        await s.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: r.identifier }).catch(() => {});
        await evaluate(s, offSource(r.bodyId)).catch(() => {});
      }
    }));
    leaving.delete(rec);
    for (const id of rec.on.keys()) pages.get(id)?.bridge?.partOff();
    if (Array.isArray(rec.netCleanups)) {
      for (const off of rec.netCleanups) { try { await off(); } catch {} }
    }
  }

  // Install CDP Fetch.enable network interception rules on a page session.
  async function installNetworkOn(session, rules) {
    const patterns = rules.map((r) => ({
      urlPattern: typeof r.urlPattern === "string" && r.urlPattern ? r.urlPattern : "*",
      requestStage: r.stage === "response" ? "Response" : "Request",
    }));
    await session.send("Fetch.enable", { patterns });
    const handler = async (ev) => {
      const url = ev?.request?.url || "";
      const rule = rules.find((r) => !r.urlPattern || r.urlPattern === "*" || url.includes(r.urlPattern.replace(/\*/g, "")));
      if (!rule) {
        await session.send("Fetch.continueRequest", { requestId: ev.requestId }).catch(() => {});
        return;
      }
      if (rule.block === true) {
        await session.send("Fetch.failRequest", { requestId: ev.requestId, errorReason: "BlockedByClient" }).catch(() => {});
        return;
      }
      if (rule.body != null || rule.status != null) {
        const hdrs = Object.entries(rule.responseHeaders || { "content-type": "application/json" }).map(([name, value]) => ({ name, value: String(value) }));
        const bodyStr = typeof rule.body === "string" ? rule.body : JSON.stringify(rule.body ?? "");
        await session.send("Fetch.fulfillRequest", {
          requestId: ev.requestId,
          responseCode: Number(rule.status) || 200,
          responseHeaders: hdrs,
          body: Buffer.from(bodyStr, "utf8").toString("base64"),
        }).catch(() => {});
        return;
      }
      const nextHeaders = rule.headers
        ? Object.entries({ ...(ev.request?.headers || {}), ...rule.headers }).map(([name, value]) => ({ name, value: String(value) }))
        : undefined;
      await session.send("Fetch.continueRequest", {
        requestId: ev.requestId,
        ...(rule.url ? { url: rule.url } : {}),
        ...(nextHeaders ? { headers: nextHeaders } : {}),
      }).catch(() => {});
    };
    session.on("Fetch.requestPaused", handler);
    return async () => {
      session.off?.("Fetch.requestPaused", handler);
      await session.send("Fetch.disable").catch(() => {});
    };
  }

  async function applyPart(part, { mod } = {}) {
    alive();
    const bodies = normalize(part);
    const networkRules = Array.isArray(part.network) ? part.network.filter((r) => r && typeof r === "object") : [];
    if (!bodies.length && !networkRules.length) throw new Error("a web part needs css, js, or network");
    const where = normalizeWhere(part.where);
    const includeWorkers = Boolean(where?.targetTypes?.length);
    if (includeWorkers) {
      const auto = { autoAttach: true, waitForDebuggerOnStart: false, flatten: true };
      await root.send("Target.setAutoAttach", { ...auto, filter: autoAttachFilter(true) }).catch(() => {});
      for (const t of await conn.listTargets().catch(() => [])) upsert(t);
    }
    const id = typeof part.id === "string" && part.id ? part.id : `web-${++seq}-${Date.now().toString(36)}`;
    await removePart(id); // re-applying a part id replaces what it installed before

    // Which pages, now.
    let targets;
    if (!where || where.page) {
      const p = pageByRef(where?.page);
      const c = classify(p.info, { includeWorkers });
      if (c.access !== "write") throw new Error(c.why);
      if (where?.url && !urlMatches(where, p.info.url)) throw new Error(`that page (${p.info.url}) doesn't match ${where.url.join(", ")}`);
      targets = [p];
    } else {
      const wins = where.window != null ? new Map(await Promise.all(pageList().map(async p => [p.id, (await windowOf(p.id))?.windowId ?? null]))) : new Map();
      // Password and security pages aren't touched at all (not even set up); the
      // guard keeps the part off them if another page navigates there.
      targets = pageList().filter(p => {
        if (includeWorkers && !where.targetTypes.includes(p.info.type)) return false;
        return classify(p.info, { includeWorkers }).access === "write" && matches(where, p, { current, windowOf: id => wins.get(id) ?? null });
      });
    }
    const internal = targets.some(p => classify(p.info, { includeWorkers }).internal) || (!!where && !where.page && (where.all || where.window != null || (where.url || []).some(g => /^[a-z-]+:\/\/?/i.test(g) && !/^(https?|file):/i.test(g))));
    for (const b of bodies) if (b.kind === "js") { const c = screenCode(b.js, { internal }); if (!c.ok) throw new Error(c.reason); }

    // The program capability this part declared. The actions are validated
    // against the allowlist; the token is either one minted here (direct
    // session.apply, e.g. tests) or one apply.js already minted via
    // grantProgram and passed as part.programToken (the mod flow, mirroring how
    // a backend endpoint's token is granted). Either way the token is injected
    // into this part's kit code only (installOn), never a page global.
    const programActions = normalizeProgram(part.program);
    const programToken = programActions
      ? (typeof part.programToken === "string" && part.programToken ? part.programToken : grantProgram(programActions).token)
      : null;

    // A part that only styles its page puts nothing there that could call.
    const calls = bodies.some(b => b.js) || networkRules.length > 0, code = calls ? mod?.code ?? bodies.map(b => b.js || "").join("\n") : "";
    const rec = { id, where, programToken, mod: mod?.id, code, servers: new Map((calls && mod?.features || []).map(f => [f, true])), bodies: bodies.map((b, i) => ({ id: bodies.length > 1 ? `${id}#${i}` : id, body: b })), on: new Map(), netCleanups: [] };
    parts.set(id, rec);
    // Every page at once; wait for all to settle so a failure's cleanup sees
    // everything that was installed.
    const results = await Promise.allSettled(targets.map(async (p) => {
      if (bodies.length) await installOn(rec, p, { runNow: classify(p.info, { includeWorkers }).access === "write" && urlMatches(where, p.info.url), judged: p.info.url });
      if (networkRules.length) {
        const s = await ready(p);
        rec.netCleanups.push(await installNetworkOn(s, networkRules));
      }
    }));
    const failed = results.find(r => r.status === "rejected");
    if (failed) { await removePart(id); throw failed.reason; }
    return { handle: { adapter: name, id, ids: rec.bodies.map(b => b.id), pages: [...rec.on.keys()], ...(where && { where }), ...(programActions && { programActions }), ...(networkRules.length && { network: networkRules.length }) } };
  }

  // Validate a web part's `program` declaration -> the action list, or null.
  function normalizeProgram(decl) {
    if (decl == null) return null;
    if (!Array.isArray(decl) || !decl.length) throw new Error("a web part's `program` must be a non-empty array of actions");
    const actions = [...new Set(decl.map(String))];
    for (const a of actions) if (!PROGRAM_ACTIONS.has(a)) throw new Error(`unknown program action "${a}" (one of ${[...PROGRAM_ACTIONS].join(", ")})`);
    return actions;
  }

  // Mint a program-capability grant (mirrors grantBackend). Returns the secret
  // token and a release that revokes it. The token lives only here in Node and
  // is injected into one mod's kit code; a page script that never received it
  // cannot use the capability.
  function grantProgram(actions) {
    const list = normalizeProgram(actions) || [];
    const token = randomBytes(18).toString("hex");
    programGrants.set(token, { actions: new Set(list), opened: new Set() });
    let released = false;
    return { token, release: () => { if (released) return; released = true; programGrants.delete(token); } };
  }

  // ---- listing -------------------------------------------------------------------

  // The endpoints the app calls (endpoints.js): the first ask starts a
  // recorder on that page, which keeps listening until Morse detaches; every
  // ask returns what it heard, grouped. The first also lists what the page
  // had fetched before (URLs only, from resource timing).
  async function endpointsOf(p, s, query) {
    if (!p.netlog || p.netlogSession !== s) { p.netlog = createRecorder(s); p.netlogSession = s; }
    const first = !p.netlog.recording;
    if (query.reset) p.netlog.reset();
    await p.netlog.start();
    const snap = p.netlog.snapshot({ filter: query.filter, limit: query.limit });
    if (!first) return snap;
    const r = await evaluate(s, `(${pageEarlierRequests.toString()})()`).catch(() => null);
    return { ...snap, earlier: earlierPatterns(r?.result?.value || []), note: "Listening from now on: use the app (ui_act, or ask the person) and ask again to see each endpoint with its shapes and the code that calls it. `earlier` is what the page fetched before, URLs only." };
  }

  async function listPages() {
    alive();
    const list = pageList();
    const wins = await Promise.all(list.map(p => windowOf(p.id)));
    const windows = new Map();
    const out = list.map((p, i) => {
      const c = classify(p.info);
      const w = wins[i];
      if (w) { const e = windows.get(w.windowId) || { id: w.windowId, bounds: w.bounds, pages: [] }; e.pages.push(p.id); windows.set(w.windowId, e); }
      const mine = [...parts.values()].filter(r => r.on.has(p.id)).map(r => r.id);
      // Running there now: set up on the page, and its address still where the part runs
      // (a page that went to another site keeps the set-up, not the part).
      const running = c.access === "write" ? [...parts.values()].filter(r => r.on.has(p.id) && urlMatches(r.where, p.info.url)).map(r => r.id) : [];
      return {
        id: p.id, type: p.info.type, url: p.info.url, title: p.info.title,
        kind: c.kind, access: c.access, ...(c.why && { why: c.why }),
        window: w?.windowId ?? null, current: p.id === current,
        ...(p.info.openerId && { openedFrom: p.info.openerId }),
        ...(mine.length && { parts: mine }),
        ...(running.length && { running }),
      };
    });
    return { current, pages: out, windows: [...windows.values()], ...(limits.length && { limits }) };
  }

  // ---- connect -------------------------------------------------------------------

  // Program-level actions (program.js), used both by the agent's web_open /
  // web_program (program.act / undo) and, at runtime, by a saved feature's own
  // code through the program bridge (program.feature.*). Defined before connect
  // so engage() can install the program bridge on the first page.
  const program = createProgram({
    root,
    pages: () => pageList().map(p => p.info),
    page: ref => pageByRef(ref).info,
    windowOf, sessionFor, waitForPage,
    closePollMs: opts.closePollMs,
  });

  try {
    root.on("Target.targetCreated", ({ targetInfo: t }) => { upsert(t); });
    root.on("Target.targetInfoChanged", ({ targetInfo: t }) => { upsert(t); });
    root.on("Target.targetDestroyed", ({ targetId }) => drop(targetId));
    root.on("Target.attachedToTarget", e => { onAttached(e).catch(() => {}); });
    await root.send("Target.setDiscoverTargets", { discover: true }).catch(() => limits.push("this program doesn't report new pages as they open"));
    for (const t of await conn.listTargets()) { upsert(t); initial.add(t.id); }
    // Let the program attach every page, and hold each new one until Morse has
    // installed the parts that reach it.
    const auto = { autoAttach: true, waitForDebuggerOnStart: true, flatten: true };
    const ok = await root.send("Target.setAutoAttach", { ...auto, filter: autoAttachFilter(false) }).then(() => true, () => false)
      || await root.send("Target.setAutoAttach", auto).then(() => true, () => false);
    autoAttach = ok;
    if (!ok) limits.push("this program won't hand Morse its new pages as they open; parts reach pages that are open now, and later ones after a reload");

    const infos = pageList().map(p => p.info);
    const pick = opts.pickPage ? opts.pickPage(infos, target) : null;
    current = pick?.id || pickCurrent();
    if (!pages.size && !current) {
      // Some embedders list nothing until asked again.
      for (const t of await conn.listTargets()) upsert(t);
      current = pickCurrent();
    }
    if (current) await engage(pages.get(current));
  } catch (e) {
    conn.close();
    throw e;
  }
  conn.root.on("close", () => ended("the app closed its debugging connection"));

  return {
    name,
    target,
    port: ep.port,

    async inspect(query = {}) {
      alive();
      const what = query.what;
      if (what === "pages" || what === "windows") return listPages();
      if (what === "program") return program.act(query.action || {});
      if (what === "errors") return partErrors();
      const p = pageByRef(query.page);
      const c = classify(p.info);
      if (c.access === "none") throw new Error(c.why);
      if (what === "eval") {
        if (c.access !== "write") throw new Error(c.why);
        const sc = screenCode(query.expression, { internal: c.internal });
        if (!sc.ok) throw new Error(sc.reason);
      }
      const s = await ready(p);
      if (what === "endpoints") return endpointsOf(p, s, query);
      return inspect(s, query, { scriptsSettleMs: opts.scriptsSettleMs });
    },

    // part: { kind:"web", css?, js?, deep?, where? } (both css and js: CSS
    // first, then JS, as two tracked bodies under one handle), or
    // { kind:"css", css } / { kind:"js", js }.
    apply: applyPart,

    async revert(handle) {
      if (handle?.program) return gone ? true : program.undo(handle.id);
      const id = handle?.id || (handle?.ids?.[0] || "").split("#")[0];
      if (!id) return false;
      if (gone) return true; // the program and our connection are gone; nothing is left applied
      await removePart(id);
      return true;
    },

    pages: listPages,
    async program(action) { alive(); return program.act(action || {}); },

    // Let pages reach one Morse Backend feature (a mod's backend part).
    grantBackend: granting({ grants, hearing, onRelease: opts.onRelease }),

    // Grant a web part the runtime program capability for `actions` (a subset of
    // PROGRAM_ACTIONS). Returns { token, release }; apply.js passes the token to
    // apply() as part.programToken so it reaches that part's kit code, and
    // stores release in the mod's transaction so revert revokes it. Mirrors
    // grantBackend. (A direct session.apply of a part that declares `program`
    // mints its own token; this is the path src/mods uses.)
    grantProgram,

    async detach() {
      if (gone) return;
      for (const id of [...parts.keys()].reverse()) await removePart(id);
      await program.undoAll().catch(() => {});
      await root.send("Target.setAutoAttach", { autoAttach: false, waitForDebuggerOnStart: false }).catch(() => {});
      await root.send("Target.setDiscoverTargets", { discover: false }).catch(() => {});
      for (const p of pageList()) {
        if (!p.session) continue;
        await p.netlog?.stop().catch(() => {});
        if (p.engaged) {
          await evaluate(p.session, DISPOSE_SOURCE).catch(() => {});
          await p.bridge?.dispose().catch(() => {});
          await p.progBridge?.dispose().catch(() => {});
        }
        try { p.session.detachTarget(); } catch {}
      }
      conn.close();
      ended("requested");
    },

    on(event, fn) { emitter.on(event, fn); return () => emitter.off(event, fn); },
  };
}

function normalize(part) {
  if (!part || typeof part !== "object") return [];
  const deep = part.deep === true;
  if (part.kind === "css") return typeof part.css === "string" ? [{ kind: "css", css: part.css, deep }] : [];
  if (part.kind === "js") return typeof part.js === "string" ? [{ kind: "js", js: part.js }] : [];
  const out = [];
  if (typeof part.css === "string" && part.css) out.push({ kind: "css", css: part.css, deep });
  if (typeof part.js === "string" && part.js) out.push({ kind: "js", js: part.js });
  return out;
}

// Does a feature's js name this Morse Backend feature? Its id anywhere in it counts, in
// a string, as a key, in one part for another, but not inside a longer name: the js
// isn't followed, so nothing that names it is missed. Js that never says backend or
// audio asks for none.
export function namesServer(code, id) {
  return /backend|audio/i.test(code) && new RegExp(`(?:^|[^A-Za-z0-9_-]|\\\\[nrt])${id.replaceAll(".", "\\.")}(?![A-Za-z0-9_-])`).test(code);
}
// Does js ask for one by something else than a plain name? morse.backend(a + b), or
// morse or its backend() under another name.
// (const S = "lyrics"; morse.backend(S) is a plain name too.)
const NOT_A_NAME = /\bmorse\s*(?:\?\.|\.)\s*(?:backend|audio)\b(?!\s*\(\s*(["'`])[A-Za-z0-9._-]+\1\s*\))|\bmorse\s*(?:\?\.\s*)?\[|(?:[=(,{>]|\breturn\b)\s*morse\s*(?:[;,)}\n]|$)/;
export function buildsNames(js) {
  if (!/backend|audio/i.test(js)) return false;
  const names = new Set([...js.matchAll(/\bconst\s+([\w$]+)\s*=\s*(["'`])[A-Za-z0-9._-]+\2\s*(?:[;,\n]|$)/g)].map(m => m[1]));
  return NOT_A_NAME.test(js.replace(/(\bmorse\s*(?:\?\.|\.)\s*(?:backend|audio)\s*\(\s*)([\w$]+)(?=\s*\))/g, (call, head, v) => (names.has(v) ? `${head}"x"` : call)));
}

function describeException(d) {
  return d?.exception?.description || d?.text || "mod code failed to run";
}

// ---- inspect -----------------------------------------------------------------
//
// query.what:
//   "outline" (default) — a compact DOM outline from query.root, query.depth
//   "element"           — the elements matching query.selector (or at query.at
//                          {x,y}), with query.fields of text|html|styles|rect|attributes;
//                          query.deep also looks inside open shadow roots
//                          (web components: a program's own pages, many apps)
//   "computed"          — computed style of query.selector, query.props
//   "globals"           — non-standard globals the page defines
//   "listeners"         — event listeners on query.selector
//   "eval"              — evaluate query.expression and return its value. This
//                          is NOT read-only: anything it changes is outside any
//                          mod and is not undone by revert or detach.
//   "screenshot"        — { mime, base64 } PNG of the page's viewport
//   "modules"           — the app's own JavaScript, read-only: with query.query
//                          (text, or a regex with query.regex), the modules that
//                          contain it, each with short excerpts; with
//                          query.module, that module's source (bounded, from
//                          query.offset). Webpack apps (__webpack_modules__,
//                          webpackChunk* globals) list their modules; anything
//                          else is searched script by script over the debugger,
//                          with pauses skipped so a `debugger;` can't stop the app.
// A selector/at without `what` means "element".

async function inspect(session, query, { scriptsSettleMs } = {}) {
  const what = query.what || (query.selector || query.at ? "element" : "outline");
  const ev = async (expression, { awaitPromise = false, byValue = true } = {}) => {
    const r = await session.send("Runtime.evaluate", { expression, returnByValue: byValue, awaitPromise });
    if (r.exceptionDetails) throw new Error(describeException(r.exceptionDetails));
    return r.result;
  };
  switch (what) {
    case "eval": {
      const r = await session.send("Runtime.evaluate", { expression: String(query.expression || ""), returnByValue: true, awaitPromise: query.awaitPromise !== false });
      if (r.exceptionDetails) return { error: describeException(r.exceptionDetails) };
      return { value: r.result?.value };
    }
    case "element":
      return { elements: (await ev(`(${pageElements.toString()})(${JSON.stringify({ selector: query.selector || null, at: query.at || null, fields: query.fields || null, limit: query.limit || 10, deep: query.deep === true })})`)).value };
    case "computed":
      return { selector: query.selector || "body", computed: (await ev(`(${pageComputed.toString()})(${JSON.stringify(query.selector || "body")}, ${JSON.stringify(query.props || null)})`)).value };
    case "globals":
      return { globals: (await ev(`(${pageGlobals.toString()})()`)).value };
    case "listeners": {
      const group = "morse-inspect";
      try {
        const node = await session.send("Runtime.evaluate", { expression: `document.querySelector(${JSON.stringify(query.selector || "body")})`, objectGroup: group });
        if (!node.result?.objectId) return { selector: query.selector, listeners: [] };
        const l = await session.send("DOMDebugger.getEventListeners", { objectId: node.result.objectId });
        return { selector: query.selector, listeners: (l.listeners || []).map(x => ({ type: x.type, useCapture: x.useCapture, passive: x.passive, once: x.once })) };
      } finally { await session.send("Runtime.releaseObjectGroup", { objectGroup: group }).catch(() => {}); }
    }
    case "screenshot": {
      const r = await session.send("Page.captureScreenshot", { format: "png" }, { timeoutMs: 15000 });
      return { mime: "image/png", base64: r.data };
    }
    case "theme":
      return { theme: (await ev(`(${pageTheme.toString()})(${JSON.stringify({ root: query.root || null, sample: query.sample || null })})`)).value };
    case "outline":
      return { outline: (await ev(`(${domOutline.toString()})(${Math.min(Number(query.depth) || 3, 6)}, ${JSON.stringify(query.root || "body")})`)).value };
    case "modules": {
      const q = moduleQuery(query);
      if (q.error) return { error: q.error };
      // A pattern the model wrote never runs in the app's page (it could freeze the app) or on
      // this process's main thread: the page hands over module text, matched here in a vm with a
      // timeout (regexScan). Plain text and reading one module stay in the page: linear and safe.
      if (q.regex && q.module == null) {
        const probe = (await ev(`(${pageModules.toString()})(${JSON.stringify({ ...q, dump: { start: 0, maxBytes: 1 } })})`)).value;
        if (probe?.webpack) return webpackRegexSearch((start) => ev(`(${pageModules.toString()})(${JSON.stringify({ ...q, dump: { start, maxBytes: DUMP_BYTES } })})`).then((r) => r.value), q);
        return scriptSearch(session, q, scriptsSettleMs);
      }
      const r = (await ev(`(${pageModules.toString()})(${JSON.stringify(q)})`)).value;
      if (r?.webpack) return r;
      return scriptSearch(session, q, scriptsSettleMs);
    }
    default:
      throw new Error(`unknown web inspect query: ${what}`);
  }
}

const MODULE_SOURCE_MAX = 20000;
const MODULE_EXCERPT = 120;

/** A "modules" query, checked and bounded. */
export function moduleQuery(query = {}) {
  const module = query.module == null ? null : String(query.module).slice(0, 200);
  const text = typeof query.query === "string" ? query.query.slice(0, 500) : "";
  if (module == null && !text) return { error: "modules needs `query` (text to find) or `module` (an id from an earlier search)." };
  if (query.regex && text) { try { new RegExp(text); } catch (e) { return { error: `query is not a valid regex: ${e.message}` }; } }
  return {
    query: text, regex: query.regex === true, caseSensitive: query.caseSensitive === true, module,
    limit: Math.max(1, Math.min(Number(query.limit) || 15, 50)),
    offset: Math.max(0, Math.floor(Number(query.offset) || 0)),
    max: MODULE_SOURCE_MAX, excerpt: MODULE_EXCERPT,
  };
}

// Short pieces of `src` around each match of `re` (a global RegExp), at most 3.
export function excerpts(src, re, around = MODULE_EXCERPT) {
  const out = [];
  re.lastIndex = 0;
  let m, total = 0;
  while ((m = re.exec(src))) {
    total++;
    if (out.length < 3) out.push(src.slice(Math.max(0, m.index - around), Math.min(src.length, m.index + m[0].length + around)));
    if (m[0].length === 0) re.lastIndex++;
    if (total >= 1000) break;
  }
  return { out, total };
}

// Model-written patterns run only in a worker thread (regex-scan.js inside
// regex-worker.js), each scan with a hard vm timeout: never in the app's page,
// never on this process's main thread.
const SEARCH_BUDGET_MS = 4000;
const DUMP_BYTES = 2_000_000;

/** A worker that scans sources with a pattern; scan() rejects with code "too_slow" past its time. */
export function createScanner({ budgetMs = SEARCH_BUDGET_MS } = {}) {
  const worker = new Worker(new URL("./regex-worker.js", import.meta.url));
  worker.unref();
  let seq = 0;
  const waiting = new Map();
  const fail = (e) => { for (const w of waiting.values()) w.reject(e); waiting.clear(); };
  worker.on("message", ({ id, results, error }) => {
    const w = waiting.get(id); if (!w) return;
    waiting.delete(id);
    if (error === "too_slow") w.reject(Object.assign(new Error(TOO_SLOW), { code: "too_slow" }));
    else if (error) w.reject(new Error(error)); else w.resolve(results);
  });
  worker.on("error", fail);
  return {
    scan(items, q) {
      const id = ++seq;
      return new Promise((resolve, reject) => {
        // The worker's own vm timeout stops a scan; this is the backstop if it ever doesn't.
        const timer = setTimeout(() => { waiting.delete(id); worker.terminate(); reject(Object.assign(new Error(TOO_SLOW), { code: "too_slow" })); }, budgetMs + 2000);
        timer.unref?.();
        waiting.set(id, { resolve: (r) => { clearTimeout(timer); resolve(r); }, reject: (e) => { clearTimeout(timer); reject(e); } });
        worker.postMessage({ id, items, q: { query: q.query, caseSensitive: q.caseSensitive, excerpt: q.excerpt } });
      });
    },
    close() { return worker.terminate(); },
  };
}

// A regex search of a webpack app: module text in batches from the page,
// matched here (regexScan), within the overall budget.
async function webpackRegexSearch(batch, q) {
  const started = Date.now();
  const matches = [];
  let scanned = 0, modules = 0, start = 0;
  const scanner = createScanner();
  try {
    while (start != null && matches.length < q.limit && Date.now() - started < SEARCH_BUDGET_MS) {
      const b = await batch(start);
      if (!b?.webpack) break;
      modules = b.modules;
      const items = (b.batch || []).map(({ id, src }) => ({ id, src }));
      const lengths = new Map((b.batch || []).map(({ id, length }) => [id, length]));
      for (const r of await scanner.scan(items, q)) {
        if (matches.length >= q.limit) break;
        scanned++;
        if (r.total) matches.push({ module: r.id, length: lengths.get(r.id), count: r.total, excerpts: r.out });
      }
      start = b.next;
    }
  } catch (e) {
    if (e?.code === "too_slow") return { error: TOO_SLOW };
    throw e;
  } finally { scanner.close(); }
  return { webpack: true, modules, scanned, matches, ...(scanned < modules && matches.length < q.limit && { note: "Stopped early (time); narrow the query." }) };
}

// Not webpack (or webpack that hides its modules): search each script the
// page loaded, through the debugger. Pauses are skipped while it is on, so a
// `debugger;` statement in the app can't stop it, and it is turned off after.
async function scriptSearch(session, q, settleMs = 250) {
  const scripts = [];
  // Only scripts the page loaded (they have a URL): code evaluated over the debugging
  // port, Morse's own search included, has none, and would match its own query.
  const off = session.on("Debugger.scriptParsed", (p) => {
    if (scripts.length < 3000 && p.url) scripts.push({ id: p.scriptId, url: p.url, length: p.length || 0 });
  });
  try {
    await session.send("Debugger.enable", {}, { timeoutMs: 10000 });
    await session.send("Debugger.setSkipAllPauses", { skip: true }).catch(() => {});
    await new Promise((r) => setTimeout(r, settleMs)); // the page's existing scripts are announced right after enable
    if (q.module != null) {
      const s = scripts.find((x) => x.id === q.module);
      if (!s) return { webpack: false, script: q.module, found: false, scripts: scripts.length };
      const { scriptSource = "" } = await session.send("Debugger.getScriptSource", { scriptId: s.id }, { timeoutMs: 15000 });
      return { webpack: false, script: s.id, url: s.url, length: scriptSource.length, offset: q.offset, source: scriptSource.slice(q.offset, q.offset + q.max), more: q.offset + q.max < scriptSource.length };
    }
    // Plain text: the debugger's own search (no pattern runs), then excerpts here. A pattern:
    // never handed to the app's debugger; each source is matched here (regexScan, with a timeout).
    const plain = q.regex ? null : new RegExp(q.query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), q.caseSensitive ? "g" : "gi");
    const matches = [];
    const started = Date.now();
    let scanner = null;
    try {
    for (const s of scripts) {
      if (matches.length >= q.limit || Date.now() - started >= SEARCH_BUDGET_MS) break;
      if (plain) {
        const found = await session.send("Debugger.searchInContent", { scriptId: s.id, query: q.query, caseSensitive: q.caseSensitive, isRegex: false }, { timeoutMs: 10000 }).catch(() => null);
        if (!found?.result?.length) continue;
      }
      const { scriptSource = "" } = await session.send("Debugger.getScriptSource", { scriptId: s.id }, { timeoutMs: 15000 }).catch(() => ({}));
      let hit;
      try { hit = plain ? excerpts(scriptSource.slice(0, SCAN_MAX), plain, q.excerpt) : (await (scanner ||= createScanner()).scan([{ id: s.id, src: scriptSource }], q))[0]; }
      catch (e) { if (e?.code === "too_slow") return { error: TOO_SLOW }; throw e; }
      if (hit.total) matches.push({ script: s.id, url: s.url, length: scriptSource.length, count: hit.total, excerpts: hit.out });
    }
    } finally { scanner?.close(); }
    return { webpack: false, scripts: scripts.length, matches, note: "Not webpack: these are the page's scripts; pass a script id as `module` to read one." };
  } finally {
    off();
    await session.send("Debugger.disable").catch(() => {});
  }
}

// These run in the page.

// The app's webpack modules (a factory per id), read without running any of
// them: __webpack_modules__, a global __webpack_require__.m, and the module
// tables in webpackChunk*/webpackJsonp* arrays. { webpack:false } when none.
function pageModules({ query, regex, caseSensitive, module, limit, offset, max, excerpt, dump }) {
  const tables = [];
  const seen = new Set();
  const add = (t, from) => { if (t && typeof t === "object" && !seen.has(t)) { seen.add(t); tables.push([t, from]); } };
  try { add(window.__webpack_modules__, "__webpack_modules__"); } catch {}
  try { if (typeof window.__webpack_require__ === "function") add(window.__webpack_require__.m, "__webpack_require__.m"); } catch {}
  for (const k of Object.getOwnPropertyNames(window)) {
    if (!/^(webpackChunk|webpackJsonp)/.test(k)) continue;
    let arr; try { arr = window[k]; } catch { continue; }
    if (Array.isArray(arr)) for (const chunk of arr) if (Array.isArray(chunk) && chunk[1] && typeof chunk[1] === "object") add(chunk[1], k);
  }
  const mods = new Map();
  for (const [t, from] of tables) {
    for (const id of Object.keys(t)) if (!mods.has(id) && typeof t[id] === "function") mods.set(id, { fn: t[id], from });
  }
  if (!mods.size) return { webpack: false };
  if (module != null) {
    const m = mods.get(String(module));
    if (!m) return { webpack: true, module: String(module), found: false, modules: mods.size };
    const src = Function.prototype.toString.call(m.fn);
    return { webpack: true, module: String(module), from: m.from, length: src.length, offset, source: src.slice(offset, offset + max), more: offset + max < src.length };
  }
  // Module text in batches for Morse to search (no pattern runs in the page): ids from
  // `start`, until about maxBytes; each source capped at 400,000 characters.
  if (dump) {
    const ids = [...mods.keys()];
    const batch = [];
    let bytes = 0, i = dump.start;
    for (; i < ids.length && bytes < dump.maxBytes; i++) {
      let src; try { src = Function.prototype.toString.call(mods.get(ids[i]).fn); } catch { continue; }
      batch.push({ id: ids[i], length: src.length, src: src.slice(0, 400000) });
      bytes += Math.min(src.length, 400000);
    }
    return { webpack: true, modules: ids.length, batch, next: i < ids.length ? i : null };
  }
  if (regex) return { webpack: true, modules: mods.size, scanned: 0, matches: [], note: "Patterns are searched by Morse, not in the page." };
  const flags = caseSensitive ? "g" : "gi";
  const re = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), flags);
  const matches = [];
  const started = Date.now();
  let scanned = 0;
  for (const [id, m] of mods) {
    if (matches.length >= limit || Date.now() - started > 4000) break;
    let src;
    try { src = Function.prototype.toString.call(m.fn); } catch { continue; }
    scanned++;
    re.lastIndex = 0;
    const ex = [];
    let hit, total = 0;
    while ((hit = re.exec(src))) {
      total++;
      if (ex.length < 3) ex.push(src.slice(Math.max(0, hit.index - excerpt), Math.min(src.length, hit.index + hit[0].length + excerpt)));
      if (hit[0].length === 0) re.lastIndex++;
      if (total >= 1000) break;
    }
    if (total) matches.push({ module: id, length: src.length, count: total, excerpts: ex });
  }
  return { webpack: true, modules: mods.size, scanned, matches, ...(scanned < mods.size && matches.length < limit && { note: "Stopped early (time); narrow the query." }) };
}

function pageElements({ selector, at, fields, limit, deep }) {
  const want = new Set(fields && fields.length ? fields : ["text", "rect", "attributes"]);
  let els = [];
  if (at) { const e = document.elementFromPoint(at.x, at.y); if (e) els = [e]; }
  else if (!deep) els = Array.from(document.querySelectorAll(selector)).slice(0, limit);
  else {
    const roots = [document];
    for (let i = 0; i < roots.length && els.length < limit; i++) {
      for (const el of roots[i].querySelectorAll("*")) {
        if (el.shadowRoot) roots.push(el.shadowRoot);
        if (els.length < limit && el.matches(selector)) els.push(el);
      }
    }
  }
  return els.map(el => {
    const o = { tag: el.tagName.toLowerCase() };
    if (el.id) o.id = el.id;
    if (want.has("text")) o.text = (el.innerText || el.textContent || "").trim().slice(0, 500);
    if (want.has("html")) o.html = el.outerHTML.slice(0, 2000);
    if (want.has("rect")) { const r = el.getBoundingClientRect(); o.rect = { x: r.x, y: r.y, width: r.width, height: r.height }; }
    if (want.has("attributes")) o.attributes = Object.fromEntries(Array.from(el.attributes).slice(0, 30).map(a => [a.name, a.value.slice(0, 200)]));
    if (want.has("styles")) { const cs = getComputedStyle(el); o.styles = Object.fromEntries(["display", "visibility", "position", "color", "background-color", "font-size", "z-index"].map(p => [p, cs.getPropertyValue(p)])); }
    return o;
  });
}
function pageComputed(selector, props) {
  const el = document.querySelector(selector);
  if (!el) return null;
  const cs = getComputedStyle(el);
  const out = {};
  for (const p of props || ["display", "color", "background-color", "font-size", "visibility", "position"]) out[p] = cs.getPropertyValue(p);
  return out;
}
function pageGlobals() {
  const frame = document.createElement("iframe");
  frame.style.display = "none";
  document.documentElement.appendChild(frame);
  const stock = new Set(Object.getOwnPropertyNames(frame.contentWindow));
  frame.remove();
  return Object.getOwnPropertyNames(globalThis).filter(k => !stock.has(k) && !k.startsWith("__morse")).slice(0, 400);
}
function domOutline(maxDepth, rootSel) {
  const root = document.querySelector(rootSel) || document.body || document.documentElement;
  if (!root) return null; // a page between documents has neither (seen on macOS, right after a navigation)
  const sel = el => {
    const parts = [];
    for (let e = el; e && e.nodeType === 1 && parts.length < 5; e = e.parentElement) {
      if (e.id) { parts.unshift("#" + CSS.escape(e.id)); break; }
      let s = e.tagName.toLowerCase();
      if (e.classList.length) s += "." + Array.from(e.classList).slice(0, 2).map(c => CSS.escape(c)).join(".");
      const sibs = e.parentElement ? Array.from(e.parentElement.children).filter(c => c.tagName === e.tagName) : [];
      if (sibs.length > 1) s += `:nth-of-type(${sibs.indexOf(e) + 1})`;
      parts.unshift(s);
    }
    return parts.join(" > ");
  };
  const walk = (el, depth) => {
    const node = { tag: el.tagName.toLowerCase(), selector: sel(el) };
    if (el.id) node.id = el.id;
    if (el.classList.length) node.classes = Array.from(el.classList).slice(0, 5);
    const text = (el.childNodes.length === 1 && el.firstChild.nodeType === 3) ? el.textContent.trim().slice(0, 60) : "";
    if (text) node.text = text;
    if (depth < maxDepth) {
      const kids = Array.from(el.children).slice(0, 20).map(c => walk(c, depth + 1));
      if (kids.length) node.children = kids;
    }
    return node;
  };
  return walk(root, 0);
}

export default { name, probe, attach, primaryTarget, isChromium };
