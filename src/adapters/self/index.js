// The self adapter: Morse's write path into Morse itself.
//
//   probe(target)        -> { ok, reason }   only Morse's own TargetContext (src/targets/self.js)
//   attach(target, opts) -> session
//   session: inspect(query), apply(part, { mod }) -> { handle }, revert(handle), detach(), on(event, fn)
//
// A self part adds one thing to Morse, for as long as its mod is on:
//
//   { kind:"self", surface:"style",   page?:"overlay"|"window"|"all", css }
//       CSS on Morse's own pages: the bar over apps ("overlay") and the
//       Morse window ("window"). Tokens (--m-*, the kit's variables), layout,
//       anything CSS can do. Morse turns it off while it asks for an OK or a
//       sign-in, and on the Keys and Account pages, so it can't hide or
//       restyle those.
//   { kind:"self", surface:"panel",   key, title, html?, css?, js? }
//       A page of its own in the Morse window, listed under "Added to Morse".
//       It runs in a sandboxed frame (app/renderer/frame.html): its own
//       origin, no network, no reach into Morse's page. Its one way out is
//       morse.backend(id), to the Backend features of the same mod.
//   { kind:"self", surface:"command", key, label, request }
//       A button in Morse's bar, over any app: pressing it asks Morse for
//       `request` there, as if the person typed it.
//   { kind:"self", surface:"tray",    key, label, request? | panel? }
//       An item in the Morse window, under "Added to Morse" (the surface kept
//       its old name from when these were in the menu bar menu): it opens this
//       mod's panel `panel`, or opens Morse over the app the person was in and
//       asks for `request`.
//
// What every applied part adds is kept in one surface (createSelfSurface),
// whoever applied it (a session's preview or the watcher's saved mod). The
// service broadcasts its state as `self.state`; the shell draws it.

import { EventEmitter } from "node:events";
import { isSelfTarget, SELF_REASONS } from "../../targets/self.js";

export const name = "self";

export const SURFACES = Object.freeze(["style", "panel", "command", "tray"]);
export const PAGES = Object.freeze(["overlay", "window", "all"]);
export const LIMITS = Object.freeze({ css: 64 * 1024, html: 128 * 1024, js: 256 * 1024, label: 40, title: 60, request: 2000 });
// How many of each Morse shows at once, across every mod: the rest wait their turn.
export const SHOWN = Object.freeze({ panels: 24, commands: 8, tray: 12 });
const KEY = /^[a-z0-9][a-z0-9-]{0,31}$/;
const FEATURE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const ALLOWED = {
  style: new Set(["kind", "surface", "page", "css"]),
  panel: new Set(["kind", "surface", "key", "title", "html", "css", "js"]),
  command: new Set(["kind", "surface", "key", "label", "request"]),
  tray: new Set(["kind", "surface", "key", "label", "request", "panel"]),
};

// One line of plain text: labels and titles are shown as text, never markup.
const oneLine = (v) => String(v).replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim();

export function validateSelfPart(part) {
  const errors = [];
  if (!part || typeof part !== "object") return { ok: false, errors: ["self part must be an object"] };
  const s = part.surface;
  if (!SURFACES.includes(s)) return { ok: false, errors: [`self part surface must be one of ${SURFACES.join(", ")}`] };
  for (const k of Object.keys(part)) if (!ALLOWED[s].has(k)) errors.push(`a ${s} self part doesn't take "${k}"`);
  const text = (k, max, { required = false } = {}) => {
    const v = part[k];
    if (v == null) { if (required) errors.push(`${s} self part needs ${k}`); return; }
    if (typeof v !== "string") { errors.push(`${s} self part ${k} must be a string`); return; }
    if (required && !v.trim()) errors.push(`${s} self part needs ${k}`);
    if (v.length > max) errors.push(`${s} self part ${k} is over ${max} characters`);
  };
  if (s !== "style") {
    if (typeof part.key !== "string" || !KEY.test(part.key)) errors.push(`${s} self part needs a key: lowercase letters, digits and '-' (at most 32)`);
  }
  if (s === "style") {
    if (part.page != null && !PAGES.includes(part.page)) errors.push(`style self part page must be one of ${PAGES.join(", ")}`);
    text("css", LIMITS.css, { required: true });
  } else if (s === "panel") {
    text("title", LIMITS.title, { required: true });
    text("html", LIMITS.html); text("css", LIMITS.css); text("js", LIMITS.js);
    if (!part.html && !part.js) errors.push("panel self part needs html or js");
  } else if (s === "command") {
    text("label", LIMITS.label, { required: true });
    text("request", LIMITS.request, { required: true });
  } else if (s === "tray") {
    text("label", LIMITS.label, { required: true });
    text("request", LIMITS.request);
    if (part.panel != null && (typeof part.panel !== "string" || !KEY.test(part.panel))) errors.push("tray self part panel must be the key of a panel part in the same mod");
    if ((part.request == null) === (part.panel == null)) errors.push("tray self part needs request or panel (one of them)");
  }
  return { ok: errors.length === 0, errors };
}

// A mod whose tray item opens a panel must carry that panel: checked with the
// whole mod (src/mods/schema.js), since one part alone can't tell.
export function selfModErrors(parts = []) {
  const errors = [];
  const panels = new Set();
  const seen = new Set();
  for (const p of parts) {
    if (p?.kind !== "self" || p.surface === "style" || typeof p.key !== "string") continue;
    const id = `${p.surface}:${p.key}`;
    if (seen.has(id)) errors.push(`two ${p.surface} self parts have the key "${p.key}"`);
    seen.add(id);
    if (p.surface === "panel") panels.add(p.key);
  }
  for (const p of parts) {
    if (p?.kind === "self" && p.surface === "tray" && typeof p.panel === "string" && !panels.has(p.panel)) {
      errors.push(`tray self part "${p.key}" opens panel "${p.panel}", which this mod doesn't have`);
    }
  }
  return errors;
}

/**
 * Everything the applied self parts add to Morse. add() and remove() keep
 * it; state() is what the shell draws; panel() finds one panel for its
 * bridge. Each change is told to every on() listener.
 */
export function createSelfSurface() {
  const entries = new Map(); // handle -> { seq, mod: { id, title, features }, part }
  const emitter = new EventEmitter();
  emitter.setMaxListeners(0);
  let seq = 0, version = 0;
  const changed = () => { version++; emitter.emit("change"); };

  function add(part, mod) {
    const v = validateSelfPart(part);
    if (!v.ok) throw new Error(`invalid self part: ${v.errors.join(", ")}`);
    const id = String(mod?.id || "");
    if (!id) throw new Error("a self part is applied as part of a mod");
    const handle = `self_${++seq}`;
    const features = (Array.isArray(mod?.features) ? mod.features : []).filter((f) => typeof f === "string" && FEATURE.test(f));
    entries.set(handle, { seq, mod: { id, title: oneLine(mod?.title || "").slice(0, 80), features: [...new Set(features)] }, part: { ...part } });
    changed();
    return handle;
  }

  function remove(handle) {
    if (entries.delete(handle)) changed();
  }

  const ordered = () => [...entries.values()].sort((a, b) => a.seq - b.seq);
  // A mod applied twice (its preview and its saved copy, for a moment) shows once: the newest.
  const latest = () => {
    const byKey = new Map();
    for (const e of ordered()) byKey.set(`${e.mod.id}|${e.part.surface}|${e.part.surface === "style" ? `${e.seq}` : e.part.key}`, e);
    return [...byKey.values()].sort((a, b) => a.seq - b.seq);
  };

  function state() {
    const styles = { overlay: "", window: "" };
    const panels = [], commands = [], tray = [];
    for (const { mod, part } of latest()) {
      if (part.surface === "style") {
        const css = `/* ${mod.id} */\n${part.css}\n`;
        const page = part.page || "all";
        if (page === "overlay" || page === "all") styles.overlay += css;
        if (page === "window" || page === "all") styles.window += css;
      } else if (part.surface === "panel") {
        panels.push({ id: `${mod.id}:${part.key}`, modId: mod.id, title: oneLine(part.title), html: part.html || "", css: part.css || "", js: part.js || "" });
      } else if (part.surface === "command") {
        commands.push({ id: `${mod.id}:${part.key}`, modId: mod.id, label: oneLine(part.label), request: part.request });
      } else if (part.surface === "tray") {
        tray.push({ id: `${mod.id}:${part.key}`, modId: mod.id, label: oneLine(part.label), ...(part.request != null ? { request: part.request } : { panel: `${mod.id}:${part.panel}` }) });
      }
    }
    return {
      version,
      styles,
      panels: panels.slice(0, SHOWN.panels),
      commands: commands.slice(0, SHOWN.commands),
      tray: tray.slice(0, SHOWN.tray),
    };
  }

  /** The panel `id` ("<modId>:<key>") on show now, with the Backend features its mod may call. */
  function panel(id) {
    let found = null;
    for (const e of latest()) if (e.part.surface === "panel" && `${e.mod.id}:${e.part.key}` === id) found = e;
    return found ? { id, modId: found.mod.id, features: [...found.mod.features] } : null;
  }

  return {
    add, remove, state, panel,
    get size() { return entries.size; },
    on(fn) { emitter.on("change", fn); return () => emitter.off("change", fn); },
  };
}

// The one surface the running service draws from.
export const surface = createSelfSurface();

/** This adapter, adding to another surface (a test's, or a composition's own). */
export function bindSurface(into) {
  return { name, probe, attach: (target, opts = {}) => attach(target, { ...opts, surface: into }) };
}

// Headers a panel may send to its feature: what describes the body and what
// the feature reads. Never one that says who is calling (the token is Morse's).
const SAFE_HEADER = /^(content-type|accept|x-[a-z0-9-]{1,40})$/i;

/**
 * A panel's call through its bridge: { op:"backend", feature, path, method?, body?, headers? }.
 * Only a feature of the panel's own mod, only under that feature's routes
 * (backend.call keeps the path under /f/<feature>/).
 */
export async function callPanel(s, panelId, req = {}, { backend } = {}) {
  const p = s.panel(String(panelId || ""));
  if (!p) throw Object.assign(new Error("That page isn't in Morse any more"), { code: "gone" });
  const op = String(req?.op || "");
  if (op !== "backend") throw new Error(`a Morse page can't do "${op.slice(0, 40)}"`);
  const feature = String(req.feature || "");
  if (!p.features.includes(feature)) throw new Error(`feature "${feature.slice(0, 64)}" isn't part of this page's change`);
  if (!backend?.call) throw new Error("the Morse Backend isn't available");
  const method = String(req.method || (req.body != null ? "POST" : "GET")).toUpperCase();
  if (!/^(GET|POST|PUT|PATCH|DELETE)$/.test(method)) throw new Error(`a Morse page can't send ${method.slice(0, 10)}`);
  const headers = {};
  if (req.headers && typeof req.headers === "object") {
    for (const [k, v] of Object.entries(req.headers).slice(0, 16)) if (SAFE_HEADER.test(k) && typeof v === "string" && v.length <= 1024) headers[k] = v;
  }
  const path = typeof req.path === "string" ? req.path.slice(0, 2048) : "/";
  const body = req.body == null || method === "GET" ? undefined : req.body;
  return backend.call(feature, path, { method, headers, ...(body !== undefined ? { body } : {}) });
}

export async function probe(target) {
  return isSelfTarget(target)
    ? { ok: true, reason: SELF_REASONS.self }
    : { ok: false, reason: "self parts change Morse itself, and this app isn't Morse" };
}

// opts.surface: the surface to add to (tests); the service's own by default.
export async function attach(target, { surface: into = surface } = {}) {
  if (!isSelfTarget(target)) throw new Error("self parts change Morse itself, and this app isn't Morse");
  const mine = new Set();
  const emitter = new EventEmitter();
  let gone = false;
  const live = () => { if (gone) throw new Error("the self adapter is detached"); };
  return {
    name,
    target,
    async inspect(query = {}) {
      live();
      const st = into.state();
      if (query.what === "state" || query.what == null) {
        return {
          styles: { overlay: st.styles.overlay.length, window: st.styles.window.length },
          panels: st.panels.map(({ id, title }) => ({ id, title })),
          commands: st.commands.map(({ id, label }) => ({ id, label })),
          tray: st.tray.map(({ id, label }) => ({ id, label })),
        };
      }
      throw Object.assign(new Error(`the self adapter can't inspect "${String(query.what).slice(0, 40)}"`), { code: "unavailable" });
    },
    // `mod` comes from src/mods/apply.js (the mod being applied and its Backend
    // features), never from the part: a part can't name another mod's features.
    async apply(part, { mod } = {}) {
      live();
      const handle = into.add(part, mod);
      mine.add(handle);
      return { handle };
    },
    async revert(handle) {
      if (!mine.delete(handle)) return;
      into.remove(handle);
    },
    async detach() {
      if (gone) return;
      gone = true;
      for (const h of mine) into.remove(h);
      mine.clear();
      emitter.emit("detached", { reason: "detached" });
      emitter.removeAllListeners();
    },
    on(event, fn) {
      emitter.on(event, fn);
      return () => emitter.off(event, fn);
    },
  };
}
