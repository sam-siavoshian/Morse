// The adapter registry. Three write paths behind one interface; this picks
// which can attach to a given target and, with attachBest, attaches the most
// capable one.
//
// Preference order (most direct change first, universal fallback last):
//   web    — JS/CSS in a Chromium-family renderer; the richest surface when the
//            app has one.
//   native — Frida into the process itself; for native apps, or deeper changes.
//   ui     — the accessibility tree + overlay parts; works on everything.
//
// Every adapter runs through src/adapters/boundaries.js before it attaches.

import * as web from "./web/index.js";
import * as native from "./native/index.js";
import * as ui from "./ui/index.js";
import { authorizeTarget } from "./boundaries.js";

export const adapters = { web, native, ui };
export const ORDER = ["web", "native", "ui"];

// The adapter objects, in preference order.
export function allAdapters() { return ORDER.map(n => adapters[n]); }

// Probe every adapter against a target. Returns, in preference order,
// [{ name, ok, reason, needsRelaunch?, relaunch? }]. Honours the TargetContext's
// own `capabilities` as a hint but always re-probes (capabilities can be stale).
export async function adaptersFor(target, opts = {}) {
  const gate = authorizeTarget(target);
  if (!gate.ok) return ORDER.map(name => ({ name, ok: false, reason: gate.reason }));
  const out = [];
  for (const name of ORDER) {
    try { out.push({ name, ...(await adapters[name].probe(target, opts[name] || {})) }); }
    catch (e) { out.push({ name, ok: false, reason: e.message }); }
  }
  return out;
}

// The adapters that can attach right now, in preference order.
export async function usableAdapters(target, opts = {}) {
  return (await adaptersFor(target, opts)).filter(a => a.ok);
}

// Attach the most capable adapter that can attach. Returns
// { adapter, name, session } or throws with a combined diagnostic. opts[name]
// is passed to that adapter's probe/attach (e.g. opts.web.backend).
export async function attachBest(target, opts = {}) {
  const probes = await adaptersFor(target, opts);
  const tried = [];
  for (const p of probes) {
    if (!p.ok) { tried.push(`${p.name}: ${p.reason}${p.needsRelaunch ? " (could relaunch)" : ""}`); continue; }
    try {
      const session = await adapters[p.name].attach(target, opts[p.name] || {});
      return { adapter: adapters[p.name], name: p.name, session, probes };
    } catch (e) {
      tried.push(`${p.name}: ${e.message}`);
      if (e.needsRelaunch) tried[tried.length - 1] += " (needs relaunch)";
    }
  }
  const err = new Error(`No adapter could attach to ${target?.name || target?.exe || "the target"}:\n  ${tried.join("\n  ")}`);
  err.probes = probes;
  throw err;
}

// Attach a specific adapter by name.
export async function attachWith(name, target, opts = {}) {
  const a = adapters[name];
  if (!a) throw new Error(`no such adapter: ${name}`);
  return a.attach(target, opts);
}

export { web, native, ui };
