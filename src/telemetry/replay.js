// Recordings of Morse's own windows (the bar and the Morse window), so Morse
// can see where people get stuck. A recording holds the shapes on the page and
// where the pointer went, never what the page says: the pages hand their
// changes (rrweb events, app/renderer/src/lib/replay.ts) to the shell, and
// this file is the one way out.
//
//   maskEvent(event, page, css)   one rrweb event made safe, or null to drop it
//   recordingStart(...)           from when this computer may be recorded
//   createReplay({ telemetry })   push(page, events), flush(), stop()
//
// It works by letting known-safe things through, not by looking for private ones:
//   - text: only Morse's own fixed words (LABELS), exactly; the rest is asterisks,
//     and typed text always is
//   - attributes: only those that lay the page out; no titles, links, pictures
//     (an app's icon would name the app) or accessible names
//   - styles: Morse's own stylesheet, put in here; url() taken out of inline styles
//   - the app under the bar, and added pages (frames), are never in it
//
// The "Share usage and crash reports" switch covers it: off drops what is held.

import zlib from "node:zlib";
import crypto from "node:crypto";
import path from "node:path";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { promisify } from "node:util";
import { paths } from "../shared/paths.js";
import { VERSION } from "../service/version.js";
import { usedBefore } from "./index.js";

const gzip = promisify(zlib.gzip);
export const PAGES = ["overlay", "settings"];

// Words on Morse's own buttons, pages and rows: the same on every computer.
export const LABELS = new Set([
  "Morse", "Home", "Features", "Settings", "Account", "Keys", "Keep", "Undo", "Close", "Cancel", "Stop", "Send", "Open", "Done", "Back", "Next",
  "Not now", "Allow", "Don't allow", "Open Settings", "Try again", "Show me", "Remove", "Save", "Add", "Edit", "Copy", "Copied", "Share", "On", "Off",
  "Thinking", "Working", "Auto", "Sign in", "Sign out", "Sign up", "Continue", "Continue with Google", "Continue with GitHub", "Send code", "Email", "Code",
  "Plan", "Plans", "Credits", "Add credits", "Buy", "Buy credits", "Manage plan", "Free", "Starter", "Pro", "Shortcut", "Model", "Open at login",
  "Share usage and crash reports", "Changes to Morse", "Updates", "Up to date", "Check now", "Restart to update", "Update ready", "Permissions", "Accessibility",
  "Learning how this app works", "Out of credits", "Add a key", "Saved features", "Server", "No features yet", "No keys yet", "Sign in to Morse", "Morse is ready",
  "Open Morse", "Voice to text", "Start Morse when you sign in", "Let Morse use your apps", "Automatic", "This computer", "Only on the server", "Added to Morse",
]);

const star = (s) => String(s).slice(0, 200).replace(/\S/g, "*");
export const maskText = (s) => (LABELS.has(String(s ?? "").trim()) ? String(s) : star(s ?? ""));

const LAYOUT = new Set([
  "class", "type", "role", "hidden", "disabled", "checked", "open", "inert", "rows", "cols", "colspan", "rowspan", "aria-hidden", "aria-expanded", "aria-selected", "aria-pressed", "aria-checked", "aria-disabled",
  "rr_width", "rr_height", "rr_left", "rr_top", "rr_scrollleft", "rr_scrolltop",
  // Drawings (icons): their shapes.
  "xmlns", "viewbox", "d", "fill", "fill-rule", "clip-rule", "stroke", "stroke-width", "stroke-linecap", "stroke-linejoin", "stroke-dasharray", "stroke-dashoffset",
  "x", "y", "x1", "x2", "y1", "y2", "cx", "cy", "r", "rx", "ry", "width", "height", "points", "transform", "opacity", "offset", "pathlength", "preserveaspectratio",
]);
const WORD = /^[a-z0-9_-]{0,24}$/;

// The data- attributes Morse's stylesheet names: the page looks wrong without them.
const styled = new Map();
function styledAttributes(css) {
  if (!styled.has(css)) styled.set(css, new Set((css.match(/\[(?:data|aria)-[a-z-]+/g) || []).map((m) => m.slice(1))));
  return styled.get(css);
}

const safeStyle = (v) => String(v).replace(/url\([^)]*\)?/gi, "none").replace(/(["']).*?\1/g, "''").slice(0, 4000);

function maskAttribute(name, value, css) {
  const n = name.toLowerCase();
  if (typeof value === "number" || typeof value === "boolean" || value === null) return LAYOUT.has(n) || styledAttributes(css).has(n) ? value : undefined;
  if (n === "style") {
    // rrweb sends a changed style as { property: value | [value, priority] | false }.
    if (value && typeof value === "object") {
      const one = (v) => (Array.isArray(v) ? v.map((x) => (typeof x === "string" ? safeStyle(x) : "")) : typeof v === "string" ? safeStyle(v) : false);
      return Object.fromEntries(Object.entries(value).filter(([k]) => !k.startsWith("--") && k !== "content").map(([k, v]) => [k, one(v)]));
    }
    return safeStyle(value);
  }
  if (typeof value !== "string") return undefined;
  if (LAYOUT.has(n)) return /url\(|:\/\//i.test(value) && n !== "xmlns" ? undefined : value.slice(0, 8000);
  if (styledAttributes(css).has(n) && WORD.test(value)) return value;
  return undefined;
}

function maskAttributes(attrs, css) {
  const out = {};
  for (const [k, v] of Object.entries(attrs || {})) {
    const safe = maskAttribute(k, v, css);
    if (safe !== undefined) out[k] = safe;
  }
  return out;
}

const NEVER = new Set(["script", "noscript", "iframe", "object", "embed", "meta", "title", "base"]);

// rrweb's node types: 0 document, 1 doctype, 2 element, 3 text, 4 CDATA, 5 comment.
function maskNode(node, css, parent = "") {
  if (!node || typeof node !== "object") return null;
  const keep = { type: node.type, id: node.id, ...(node.rootId !== undefined && { rootId: node.rootId }), ...(node.isShadow && { isShadow: true }) };
  const children = (tag) => (Array.isArray(node.childNodes) ? node.childNodes.map((c) => maskNode(c, css, tag)).filter(Boolean) : []);
  if (node.type === 0) return { ...keep, ...(node.compatMode && { compatMode: "CSS1Compat" }), childNodes: children("") };
  if (node.type === 1) return { ...keep, name: "html", publicId: "", systemId: "" };
  if (node.type === 3) return { ...keep, textContent: parent === "style" ? "" : maskText(node.textContent), ...(parent === "style" && { isStyle: true }) };
  if (node.type !== 2) return { ...keep, type: 3, textContent: "" }; // a comment: its id stays, since later changes may name it
  const tag = /^[a-z][a-z0-9-]*$/i.test(node.tagName || "") ? node.tagName.toLowerCase() : "div";
  const base = { ...keep, ...(node.isSVG && { isSVG: true }), ...(node.isCustom && { isCustom: true }), ...(node.isShadowHost && { isShadowHost: true }), ...(node.needBlock && { needBlock: true }) };
  if (NEVER.has(tag)) return { ...base, tagName: "noscript", attributes: {}, childNodes: [] };
  if (tag === "link") {
    const sheet = String(node.attributes?.rel || "").toLowerCase() === "stylesheet";
    return { ...base, tagName: "link", attributes: sheet ? { _cssText: css } : {}, childNodes: [] };
  }
  // Morse draws with its own names; svg's keep their case (linearGradient).
  return { ...base, tagName: node.isSVG ? node.tagName : tag, attributes: maskAttributes(node.attributes, css), childNodes: children(tag) };
}

const num = (v) => (Number.isFinite(v) ? v : 0);
const positions = (d) => ({
  source: d.source,
  positions: (Array.isArray(d.positions) ? d.positions : []).map((p) => ({ x: num(p?.x), y: num(p?.y), id: num(p?.id), timeOffset: num(p?.timeOffset) })),
});

// rrweb's incremental sources that are only places and shapes. Everything else
// (style rules, fonts, canvas, media, selections, console) is dropped.
const SOURCES = {
  0: (d, css) => ({
    source: 0,
    texts: (d.texts || []).map((t) => ({ id: num(t?.id), value: t?.value == null ? null : maskText(t.value) })),
    attributes: (d.attributes || []).map((a) => ({ id: num(a?.id), attributes: maskAttributes(a?.attributes, css) })),
    removes: (d.removes || []).map((r) => ({ parentId: num(r?.parentId), id: num(r?.id), ...(r?.isShadow && { isShadow: true }) })),
    adds: (d.adds || []).map((a) => ({ parentId: num(a?.parentId), nextId: a?.nextId ?? null, ...(a?.previousId !== undefined && { previousId: a.previousId }), node: maskNode(a?.node, css) })).filter((a) => a.node),
  }),
  1: positions,
  2: (d) => ({ source: 2, type: num(d.type), id: num(d.id), x: num(d.x), y: num(d.y), ...(Number.isFinite(d.pointerType) && { pointerType: d.pointerType }) }),
  3: (d) => ({ source: 3, id: num(d.id), x: num(d.x), y: num(d.y) }),
  4: (d) => ({ source: 4, width: num(d.width), height: num(d.height) }),
  5: (d) => ({ source: 5, id: num(d.id), text: star(d.text ?? ""), isChecked: d.isChecked === true }),
  6: positions,
  12: positions,
};

export function maskEvent(e, page, css = "") {
  if (!e || typeof e !== "object" || !PAGES.includes(page) || !Number.isFinite(e.timestamp)) return null;
  const at = { type: e.type, timestamp: e.timestamp };
  const d = e.data && typeof e.data === "object" ? e.data : {};
  if (e.type === 0 || e.type === 1) return { ...at, data: {} };
  if (e.type === 4) return { ...at, data: { href: `https://app.morse/${page}`, width: num(d.width), height: num(d.height) } };
  if (e.type === 2) {
    const node = maskNode(d.node, css);
    return node && { ...at, data: { node, initialOffset: { left: num(d.initialOffset?.left), top: num(d.initialOffset?.top) } } };
  }
  if (e.type === 3 && Object.hasOwn(SOURCES, d.source)) return { ...at, data: SOURCES[d.source](d, css) };
  return null;
}

// From when this computer may be recorded. A new install's person read a
// privacy policy that says so: from now. Someone who had Morse before
// recordings existed is told in the app, and the policy (section 13) promises
// 30 days between that and the change. Returns { from, tell, notify }: tell is
// true until they have seen the notice in the Morse window (told() then starts
// the 30 days); notify, until a notification has pointed them to it (notified()),
// which counts for nothing: it can be turned off, or missed.
export const NOTICE_MS = 30 * 24 * 60 * 60_000;
export function recordingStart({ home = paths.home, now = Date.now() } = {}) {
  const file = path.join(home, "recordings.json");
  const save = (what) => { mkdirSync(home, { recursive: true, mode: 0o700 }); writeFileSync(file, JSON.stringify(what) + "\n", { mode: 0o600 }); };
  const begin = (at) => { save({ from: new Date(at).toISOString() }); return at; };
  const settled = (from) => ({ from, tell: false, notify: false, told() {}, notified() {} });
  let kept = {};
  try { kept = JSON.parse(readFileSync(file, "utf8")) || {}; } catch {}
  const at = Date.parse(kept.from);
  if (Number.isFinite(at)) return settled(at);
  try {
    if (!kept.notified && !usedBefore(home, now)) return settled(begin(now));
  } catch { return settled(Infinity); }
  const start = {
    from: Infinity, tell: true, notify: !kept.notified,
    // Not written down: they see it again, and nothing is recorded meanwhile.
    told(at = Date.now()) { try { start.from = begin(at + NOTICE_MS); start.tell = start.notify = false; } catch {} return start.from; },
    notified(at = Date.now()) { start.notify = false; try { save({ notified: new Date(at).toISOString() }); } catch {} },
  };
  return start;
}

// A UUID that starts with the time (version 7): PostHog's session ids are.
export function sessionId(now = Date.now()) {
  const b = crypto.randomBytes(16);
  b.writeUIntBE(now, 0, 6);
  b[6] = (b[6] & 0x0f) | 0x70; b[8] = (b[8] & 0x3f) | 0x80;
  const h = b.toString("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

const IDLE_MS = 30 * 60_000;           // a new recording after half an hour of nothing
const LONGEST_MS = 12 * 60 * 60_000;
const HOLD_BYTES = 4 * 1024 * 1024;    // held while waiting to go: past it, dropped until the next full picture

/**
 * @param {{ telemetry: any, config: { key: string|null, host: string|null }, css?: (page: string) => string, from?: () => number,
 *   transport?: any, onSession?: (id: string|null) => void, flushMs?: number, now?: () => number, log?: any }} o
 */
export function createReplay({ telemetry, config, css = () => "", from = () => 0, transport = globalThis.fetch, onSession = () => {}, flushMs = 5000, now = Date.now, log = () => {} }) {
  let session = null;                  // { id, started, last, windows: { page: id } }
  const held = new Map();              // page -> { events, bytes }
  const broken = new Set();            // pages waiting for a full picture after something was dropped
  let timer = null, sending = Promise.resolve();

  const allowed = () => !!config?.key && !!telemetry?.active && telemetry.enabled && now() >= from();

  function current(at) {
    if (session && at - session.last < IDLE_MS && at - session.started < LONGEST_MS) { session.last = at; return session; }
    session = { id: sessionId(at), started: at, last: at, windows: Object.fromEntries(PAGES.map((p) => [p, sessionId(at)])) };
    onSession(session.id);
    return session;
  }

  function drop() {
    held.clear();
    clearTimeout(timer); timer = null;
    for (const p of PAGES) broken.add(p);
    if (session) { session = null; onSession(null); }
  }

  async function send(page, events, s) {
    if (!allowed()) return;
    const distinctId = telemetry.distinctId;
    if (!distinctId) return;
    const bytes = JSON.stringify(events);
    const body = JSON.stringify({
      token: config.key, event: "$snapshot", distinct_id: distinctId, timestamp: new Date(now()).toISOString(),
      properties: {
        token: config.key, distinct_id: distinctId, $session_id: s.id, $window_id: s.windows[page], $snapshot_data: events, $snapshot_bytes: bytes.length,
        $snapshot_source: "web", $lib: "morse-app", $lib_version: VERSION, $geoip_disable: true,
      },
    });
    const packed = await gzip(body);
    if (!allowed()) return;            // turned off while it was packed
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), 8000); t.unref?.();
    try {
      const res = await transport(`${config.host}/s/?compression=gzip-js`, { method: "POST", headers: { "Content-Type": "text/plain" }, body: packed, signal: ac.signal });
      if (!(res?.status >= 200 && res.status < 300)) log("replay", "not taken", res?.status);
    } catch (e) { log("replay", e?.message || e); } finally { clearTimeout(t); }
  }

  const api = {
    get allowed() { return allowed(); },
    get session() { return session?.id || null; },

    // Events from one of Morse's pages. True when the page should send a full
    // picture again (a new recording began, or something was dropped).
    push(page, events) {
      if (!PAGES.includes(page) || !Array.isArray(events)) return false;
      if (!allowed()) { drop(); return false; }
      const before = session?.id;
      const s = current(now());
      if (before !== s.id) for (const p of PAGES) broken.add(p);
      let sheet = "";
      try { sheet = css(page) || ""; } catch {}
      const full = events.findIndex((e) => e?.type === 2);
      if (broken.has(page)) {
        if (full < 0) return true;
        broken.delete(page);
        // The size of the page (type 4) comes just before its picture.
        events = events.slice(full > 0 && events[full - 1]?.type === 4 ? full - 1 : full);
      }
      const h = held.get(page) || { events: [], bytes: 0 };
      held.set(page, h);
      for (const e of events) {
        let safe = null;
        try { safe = maskEvent(e, page, sheet); } catch (err) { log("replay", err?.message || err); }
        if (!safe) continue;
        h.events.push(safe);
        h.bytes += JSON.stringify(safe).length;
      }
      if (h.bytes > HOLD_BYTES) { held.delete(page); broken.add(page); return true; }
      if (!timer) { timer = setTimeout(() => { api.flush(); }, flushMs); timer.unref?.(); }
      return false;
    },

    flush() {
      clearTimeout(timer); timer = null;
      if (!allowed()) { drop(); return sending; }
      const s = session, batch = [...held];
      held.clear();
      for (const [page, h] of batch) if (h.events.length && s) sending = sending.then(() => send(page, h.events, s)).catch((e) => log("replay", e?.message || e));
      return sending;
    },

    stop: drop,
  };
  for (const p of PAGES) broken.add(p);
  return api;
}
