// Firefox / Gecko WebDriver BiDi transport for the web adapter.
//
// Firefox, Firefox Nightly, Zen Browser, and LibreWolf speak WebDriver BiDi
// (W3C standard over WebSocket) when started with `--remote-debugging-port=N`.
// This module implements the BiDi wire protocol for browsing contexts, preload
// scripts, live evaluation, and network interception, exposing the same session
// surface as Morse's Chromium CDP web adapter.

import { pageTheme } from "./theme.js";
import { EventEmitter } from "node:events";
import { runNowSource, offSource } from "./kit.js";

const FIREFOX_EXE = /^(firefox(-esr|-bin|-nightly|-developer-edition)?|zen(-browser|-bin)?|librewolf)$/i;
const FIREFOX_IDS = new Set([
  "org.mozilla.firefox",
  "org.mozilla.firefoxdeveloperedition",
  "org.mozilla.nightly",
  "app.zen-browser.zen",
  "io.gitlab.librewolf-community.librewolf",
]);

export function isFirefox(target) {
  if (!target || typeof target !== "object") return false;
  if (FIREFOX_IDS.has(target.bundleId)) return true;
  const types = (target.runtimes || []).map((r) => r?.type);
  if (types.includes("gecko") || types.includes("bidi")) return true;
  const exe = String(target.exe || "").split(/[/\\]/).pop().replace(/\.exe$/i, "");
  return FIREFOX_EXE.test(exe);
}

/**
 * Check if a Firefox BiDi WebDriver session endpoint is answering on `port`.
 */
export async function bidiStatusAt(port, { fetchImpl = fetch, timeoutMs = 1500 } = {}) {
  try {
    const res = await fetchImpl(`http://127.0.0.1:${port}/status`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return null;
    const data = await res.json();
    const value = data?.value || data;
    return value?.ready !== undefined ? { port, ready: !!value.ready, message: value.message || "" } : null;
  } catch {
    return null;
  }
}

/**
 * Create a WebDriver BiDi session over HTTP and return its `webSocketUrl`.
 */
export async function createBidiSession(port, { fetchImpl = fetch, timeoutMs = 4000 } = {}) {
  const res = await fetchImpl(`http://127.0.0.1:${port}/session`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ capabilities: { alwaysMatch: { webSocketUrl: true } } }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`BiDi session creation failed (${res.status})`);
  const data = await res.json();
  const wsUrl = data?.value?.capabilities?.webSocketUrl;
  const sessionId = data?.value?.sessionId;
  if (!wsUrl) throw new Error("Firefox BiDi server did not return a webSocketUrl");
  return { sessionId, wsUrl };
}

/**
 * Minimal WebDriver BiDi JSON-RPC WebSocket client.
 */
export class BidiConnection extends EventEmitter {
  constructor(ws) {
    super();
    this.ws = ws;
    this.seq = 0;
    this.pending = new Map();
    this.closed = false;

    const onMessage = (raw) => {
      let msg;
      try { msg = JSON.parse(typeof raw === "string" ? raw : String(raw?.data ?? raw)); } catch { return; }
      if (msg.type === "event") {
        this.emit(msg.method, msg.params);
        this.emit("event", msg);
        return;
      }
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (msg.type === "error") p.reject(new Error(`${msg.error || "bidi"}: ${msg.message || "command failed"}`));
      else p.resolve(msg.result);
    };
    const onClose = () => {
      if (this.closed) return;
      this.closed = true;
      for (const p of this.pending.values()) p.reject(new Error("BiDi connection closed"));
      this.pending.clear();
      this.emit("close");
    };
    if (typeof ws.addEventListener === "function") {
      ws.addEventListener("message", onMessage);
      ws.addEventListener("close", onClose);
      ws.addEventListener("error", onClose);
    } else if (typeof ws.on === "function") {
      ws.on("message", onMessage);
      ws.on("close", onClose);
      ws.on("error", onClose);
    }
  }

  static async connect(wsUrl, { WebSocketImpl = globalThis.WebSocket, timeoutMs = 8000 } = {}) {
    if (!WebSocketImpl) throw new Error("WebSocket is not available in this Node runtime");
    const ws = new WebSocketImpl(wsUrl);
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("BiDi WebSocket connect timed out")), timeoutMs);
      const done = (err) => { clearTimeout(t); err ? reject(err) : resolve(); };
      if (typeof ws.addEventListener === "function") {
        ws.addEventListener("open", () => done(null), { once: true });
        ws.addEventListener("error", (e) => done(new Error(e?.message || "BiDi WebSocket error")), { once: true });
      } else {
        ws.once("open", () => done(null));
        ws.once("error", (e) => done(e));
      }
    });
    return new BidiConnection(ws);
  }

  send(method, params = {}, { timeoutMs = 15000 } = {}) {
    if (this.closed) return Promise.reject(new Error("BiDi connection is closed"));
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`BiDi command ${method} timed out`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  close() {
    this.closed = true;
    try { this.ws.close(); } catch {}
  }
}

/**
 * Attach to a Firefox/Gecko browser via WebDriver BiDi and expose a
 * Morse web-adapter-compatible session (`inspect`, `apply`, `revert`, `pages`, `detach`, `on`).
 */
export async function attachBidi(target, { endpoint, fetchImpl = fetch, WebSocketImpl = globalThis.WebSocket } = {}) {
  let wsUrl = endpoint?.wsUrl || null;
  let sessionId = null;
  if (!wsUrl) {
    if (!endpoint?.port) throw new Error("Firefox BiDi attach needs endpoint.port or endpoint.wsUrl");
    const created = await createBidiSession(endpoint.port, { fetchImpl });
    wsUrl = created.wsUrl;
    sessionId = created.sessionId;
  }
  const conn = await BidiConnection.connect(wsUrl, { WebSocketImpl });
  const emitter = new EventEmitter();
  const applied = new Map(); // id -> { preloadIds, contexts, offSource }
  let seq = 0;

  async function listContexts() {
    const res = await conn.send("browsingContext.getTree", {});
    const out = [];
    const walk = (nodes) => {
      for (const n of nodes || []) {
        out.push({ id: n.context, url: n.url || "", title: "", type: "page", parent: n.parent || null });
        if (Array.isArray(n.children)) walk(n.children);
      }
    };
    walk(res?.contexts);
    return out;
  }

  conn.on("close", () => emitter.emit("detached", { reason: "closed" }));

  return {
    name: "web",
    engine: "bidi",
    target,
    async pages() {
      const list = await listContexts();
      return { current: list[0]?.id || null, pages: list, windows: [] };
    },
    async inspect(query = {}) {
      const list = await listContexts();
      if (query.what === "pages") return { current: list[0]?.id || null, pages: list, windows: [] };
      if (query.what === "theme") {
        const r = await conn.send("script.evaluate", { expression: `JSON.stringify((${pageTheme.toString()})(${JSON.stringify({ root: query.root || null, sample: query.sample || null })}))`, target: { context: ctx }, awaitPromise: false });
        return { theme: JSON.parse(r?.result?.value || "null") };
      }
      if (query.what === "endpoints") throw new Error("Listening to the app's requests works in Chromium-based apps; in Firefox, read the code that calls them with web_eval.");
      const ctx = query.page || list[0]?.id;
      if (!ctx) throw new Error("no Firefox browsing context found");
      if (query.what === "eval") {
        const r = await conn.send("script.evaluate", {
          expression: String(query.expression || ""),
          target: { context: ctx },
          awaitPromise: true,
        });
        return { ok: r?.type !== "exception", result: r?.result?.value ?? r?.result };
      }
      const r = await conn.send("script.evaluate", {
        expression: `JSON.stringify({ url: location.href, title: document.title, textLen: (document.body && document.body.innerText || "").length })`,
        target: { context: ctx },
        awaitPromise: false,
      });
      try { return JSON.parse(r?.result?.value || "{}"); } catch { return { url: list[0]?.url || "" }; }
    },
    async apply(part) {
      const id = typeof part.id === "string" && part.id ? part.id : `bidi-${++seq}-${Date.now().toString(36)}`;
      const list = await listContexts();
      const contexts = part.where?.page ? [part.where.page] : list.map((c) => c.id);
      const runSrc = runNowSource(id, { css: part.css, js: part.js, deep: !!part.deep });
      const offSrc = offSource(id);
      const preloadIds = [];

      // Register preload script for reloads / new navigations.
      const pre = await conn.send("script.addPreloadScript", {
        functionDeclaration: `() => { ${runSrc} }`,
        ...(contexts.length ? { contexts } : {}),
      });
      if (pre?.script) preloadIds.push(pre.script);

      // Evaluate immediately on live contexts.
      for (const context of contexts) {
        await conn.send("script.evaluate", {
          expression: runSrc,
          target: { context },
          awaitPromise: false,
        }).catch(() => {});
      }

      // Optional declarative network interception via BiDi network.addIntercept.
      const interceptIds = [];
      if (Array.isArray(part.network) && part.network.length) {
        for (const rule of part.network) {
          const ic = await conn.send("network.addIntercept", {
            phases: [rule.stage === "response" ? "responseStarted" : "beforeRequestSent"],
            urlPatterns: rule.urlPattern ? [{ type: "string", pattern: rule.urlPattern }] : [],
          }).catch(() => null);
          if (ic?.intercept) interceptIds.push(ic.intercept);
        }
      }

      applied.set(id, { preloadIds, interceptIds, contexts, offSrc });
      return { handle: { adapter: "web", engine: "bidi", id } };
    },
    async revert(handle) {
      const rec = applied.get(handle?.id);
      if (!rec) return true;
      applied.delete(handle.id);
      for (const script of rec.preloadIds) {
        await conn.send("script.removePreloadScript", { script }).catch(() => {});
      }
      for (const intercept of rec.interceptIds) {
        await conn.send("network.removeIntercept", { intercept }).catch(() => {});
      }
      for (const context of rec.contexts) {
        await conn.send("script.evaluate", { expression: rec.offSrc, target: { context }, awaitPromise: false }).catch(() => {});
      }
      return true;
    },
    async detach() {
      for (const id of [...applied.keys()]) await this.revert({ id }).catch(() => {});
      conn.close();
      if (sessionId && endpoint?.port) {
        await fetchImpl(`http://127.0.0.1:${endpoint.port}/session/${sessionId}`, { method: "DELETE" }).catch(() => {});
      }
    },
    on(ev, fn) { emitter.on(ev, fn); return () => emitter.off(ev, fn); },
  };
}

export default { isFirefox, bidiStatusAt, createBidiSession, BidiConnection, attachBidi };
