// Universal OS Network Adapter (`kind: "network"`):
//   Starts a local loopback interception proxy for rewriting HTTP/HTML/API
//   responses for any app (including Safari, Apple SIP web views, and native apps)
//   with strict safety pass-through for protected domains and clean revert.

import { EventEmitter } from "node:events";
import crypto from "node:crypto";
import { createNetworkProxy } from "./proxy.js";
import { ensureLocalCa } from "./ca.js";
import { enableOsProxy } from "./os-proxy.js";

export const name = "network";

export function validateNetworkPart(part) {
  const errors = [];
  if (!part || typeof part !== "object") return { ok: false, errors: ["network part must be an object"] };
  const rules = Array.isArray(part.rules) ? part.rules : (part.urlPattern || part.css || part.js || part.mock || part.block ? [part] : []);
  if (!rules.length) errors.push("network part needs `rules` or rule fields (urlPattern, css, js, mock, block)");
  for (const r of rules) {
    if (!r || typeof r !== "object") errors.push("each network rule must be an object");
  }
  return { ok: errors.length === 0, errors };
}

export async function probe() {
  return { ok: true, reason: "Universal local network interception adapter available" };
}

export async function attach(target = null, opts = {}) {
  const emitter = new EventEmitter();
  const ca = opts.ca !== undefined ? opts.ca : (opts.mitm ? await ensureLocalCa().catch(() => null) : null);
  const proxy = await createNetworkProxy({
    host: opts.host || "127.0.0.1",
    port: opts.port || 0,
    // Only Morse's own clients may use it; the OS proxy setting can't send a password.
    token: opts.osProxy ? null : (opts.token || crypto.randomBytes(18).toString("hex")),
    ca,
    mitm: opts.mitm ?? !!ca,
    upstreamTls: opts.upstreamTls || {},
  });
  let osProxyHandle = null;
  if (opts.osProxy) {
    osProxyHandle = await enableOsProxy({
      host: proxy.host,
      port: proxy.port,
      platform: opts.platform || target?.platform || process.platform,
      run: opts.run,
    });
  }
  const handles = new Map();
  let seq = 0;

  return {
    name,
    target,
    proxyUrl: proxy.url,
    proxyPort: proxy.port,
    mitm: proxy.mitm,

    async inspect() {
      return { proxyUrl: proxy.url, mitm: proxy.mitm, osProxy: !!osProxyHandle, rules: proxy.listRules() };
    },

    async apply(part) {
      const v = validateNetworkPart(part);
      if (!v.ok) throw new Error(`invalid network part: ${v.errors.join("; ")}`);
      const id = typeof part.id === "string" && part.id ? part.id : `net-${++seq}-${Date.now().toString(36)}`;
      const list = Array.isArray(part.rules) ? part.rules : [part];
      const ruleIds = [];
      list.forEach((r, idx) => {
        const rid = `${id}:${idx}`;
        proxy.addRule(rid, r);
        ruleIds.push(rid);
      });
      handles.set(id, ruleIds);
      return { handle: { adapter: name, id }, proxyUrl: proxy.url, rules: ruleIds.length };
    },

    async revert(handle) {
      const id = handle?.id;
      const rids = id ? handles.get(id) : null;
      if (!rids) return false;
      handles.delete(id);
      for (const rid of rids) proxy.removeRule(rid);
      return true;
    },

    async detach() {
      handles.clear();
      if (osProxyHandle) {
        await osProxyHandle.restore().catch(() => {});
        osProxyHandle = null;
      }
      await proxy.close();
      emitter.emit("detached", { reason: "detached" });
      emitter.removeAllListeners();
    },

    on(ev, fn) {
      emitter.on(ev, fn);
      return () => emitter.off(ev, fn);
    },
  };
}

export default { name, probe, attach, validateNetworkPart };
