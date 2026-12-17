// Overlay parts: declarative UI (buttons, panels, text) Morse draws OVER the
// target window. The desktop shell draws it; the ui adapter only emits the part
// plus the target-window bounds through on("overlay", …) and tracks handles so
// revert removes it.
//
// This module is the pure part: validate/normalise an overlay part, and the
// region math that places it relative to the window bounds. No drawing, no
// platform calls — those are ax.js (bounds) and the overlay window.
//
// An overlay: { anchor?, width?, height?, wide?, title?, offset?, elements:[element] }
//   offset    { x, y }: where the person dragged it, from the spot its anchor gives,
//             in the window's own units. It stays inside the window.
// An element: { type, id?, label?, text?, icon?, tone?, checked?, elements?, onClick?, mode?, seconds?, autostart? }
//   type      button | panel | text | label | toggle | group | timer  (panel and group hold `elements`)
//   timer     a time the parts window keeps up to date by itself, with no code in the app:
//             mode stopwatch (default: counts up, with start, pause and reset) | countdown
//             (counts down from `seconds`, 1 to 86400) | clock (the time of day). autostart
//             starts a stopwatch or countdown as soon as it shows.
//   id        a name for it (letters, digits, . _ -); else its place, "e0", "e1.2"
//   onClick   what a click does: one ui automation step, or a list of them,
//             each { kind: press|setValue|focus|type|key, selector?|path?|element?, role?, value? }
//             run by the ui adapter on the app itself. Every click is also
//             reported as a "click" event, so other parts of the mod can act on it.

import { ACTION_KINDS } from "./ax.js";

export const OVERLAY_ELEMENTS = ["button", "panel", "text", "label", "toggle", "group", "timer"];
export const TIMER_MODES = ["stopwatch", "countdown", "clock"];
export const TIMER_MAX_SECONDS = 86400;
export const ANCHORS = ["top", "bottom", "left", "right", "center", "fill", "top-left", "top-right", "bottom-left", "bottom-right"];

export function isWebOverlay(o) {
  return !!o && typeof o === "object" && (o.mode === "web" || typeof o.html === "string" || typeof o.js === "string");
}

// { ok, errors } for one overlay part: { kind:"ui", overlay:{ anchor?, elements:[…] } | { mode:"web", html?, css?, js?, interactive? } }.
export function validateOverlayPart(part) {
  const errors = [];
  const bad = m => errors.push(m);
  if (!part || part.kind !== "ui") bad('overlay part kind must be "ui"');
  const o = part?.overlay;
  if (!o || typeof o !== "object") bad("ui overlay part needs an `overlay` object");
  else {
    if (o.anchor && !ANCHORS.includes(o.anchor)) bad(`overlay.anchor must be one of ${ANCHORS.join(", ")}`);
    for (const k of ["width", "height"]) if (o[k] != null && !(Number.isFinite(o[k]) && o[k] > 0)) bad(`overlay.${k} must be a positive number`);
    if (o.offset != null && !cleanOffset(o.offset)) bad(`overlay.offset must be { x, y }, each a number from -${MAX_OFFSET} to ${MAX_OFFSET}`);
    if (o.interactive != null && typeof o.interactive !== "boolean") bad("overlay.interactive must be true or false");
    if (isWebOverlay(o)) {
      if (o.html != null && typeof o.html !== "string") bad("overlay.html must be a string");
      if (o.css != null && typeof o.css !== "string") bad("overlay.css must be a string");
      if (o.js != null && typeof o.js !== "string") bad("overlay.js must be a string");
      if (!o.html && !o.js) bad("web overlay needs html and/or js");
    } else if (!Array.isArray(o.elements) || o.elements.length === 0) bad("overlay.elements must be a non-empty array");
    else checkElements(o.elements, "", bad, 0);
  }
  return { ok: errors.length === 0, errors };
}

const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
function checkElements(list, prefix, bad, depth) {
  if (depth > 4) return bad(`elements nest too deep at ${prefix || "the top"}`);
  for (const [i, el] of list.entries()) {
    const at = `element ${prefix}${i}`;
    if (!el || typeof el !== "object") { bad(`${at} is not an object`); continue; }
    if (!OVERLAY_ELEMENTS.includes(el.type)) bad(`${at} type must be one of ${OVERLAY_ELEMENTS.join(", ")}`);
    if (el.id != null && !(typeof el.id === "string" && ID.test(el.id))) bad(`${at} id must be letters, digits, . _ or -`);
    if (el.type === "timer") checkTimer(el, at, bad);
    if (el.elements != null) {
      if (!Array.isArray(el.elements)) bad(`${at} elements must be an array`);
      else checkElements(el.elements, `${prefix}${i}.`, bad, depth + 1);
    }
    if (el.onClick != null) {
      const steps = Array.isArray(el.onClick) ? el.onClick : [el.onClick];
      if (!steps.length || steps.length > 8) bad(`${at} onClick takes 1 to 8 steps`);
      for (const st of steps) {
        if (!st || typeof st !== "object") { bad(`${at} onClick step must be an object`); continue; }
        const kind = st.kind || st.action;
        if (!ACTION_KINDS.includes(kind)) bad(`${at} onClick kind must be one of ${ACTION_KINDS.join(", ")}`);
        const hasPos = st.position && typeof st.position === "object" && Number.isFinite(st.position.x) && Number.isFinite(st.position.y);
        const where = Array.isArray(st.path) || typeof st.element === "string" || typeof st.selector === "string" || typeof st.identifier === "string" || hasPos;
        if (!where && kind !== "type" && kind !== "key") bad(`${at} onClick needs the app control: selector, path or element (or identifier/position)`);
      }
    }
  }
}

function checkTimer(el, at, bad) {
  const mode = el.mode ?? "stopwatch";
  if (!TIMER_MODES.includes(mode)) bad(`${at} timer mode must be one of ${TIMER_MODES.join(", ")}`);
  if (mode === "countdown" || el.seconds != null) {
    if (!(Number.isInteger(el.seconds) && el.seconds >= 1 && el.seconds <= TIMER_MAX_SECONDS)) {
      bad(`${at} timer seconds must be a whole number from 1 to ${TIMER_MAX_SECONDS}${mode === "countdown" ? " (a countdown needs it)" : ""}`);
    }
  }
  if (el.autostart != null && typeof el.autostart !== "boolean") bad(`${at} timer autostart must be true or false`);
  if (el.onClick != null) bad(`${at} a timer has its own start, pause and reset; it takes no onClick`);
  if (el.elements != null) bad(`${at} a timer holds no elements`);
}

// An overlay's offset as whole units, or null when it isn't a usable one.
export const MAX_OFFSET = 20000;
export function cleanOffset(o) {
  if (!o || typeof o !== "object") return null;
  const ok = (v) => typeof v === "number" && Number.isFinite(v) && Math.abs(v) <= MAX_OFFSET;
  return ok(o.x) && ok(o.y) ? { x: Math.round(o.x), y: Math.round(o.y) } : null;
}

// What the person changed on a part on screen, written into the part as the
// agent made it (its elements have no keys yet), so a saved feature keeps it:
// change = { offset?:{x,y}, timer?:{ key, seconds } }. Returns a new overlay;
// the one given is left as it was. A timer key names a countdown by its id or
// its place ("e0", "e1.2"), as normaliseOverlay does.
export function amendOverlayPart(overlay, change = {}) {
  const next = { ...overlay };
  const offset = cleanOffset(change.offset);
  if (offset) next.offset = offset;
  const t = change.timer;
  if (t && typeof t.key === "string" && validSeconds(t.seconds)) {
    const walk = (list, prefix) => (list || []).map((el, i) => {
      const key = typeof el?.id === "string" && ID.test(el.id) ? el.id : `${prefix}${i}`;
      const out = key === t.key && el?.type === "timer" && el.mode === "countdown" ? { ...el, seconds: t.seconds } : el;
      return Array.isArray(el?.elements) ? { ...out, elements: walk(el.elements, `${key}.`) } : out;
    });
    next.elements = walk(overlay?.elements, "e");
  }
  return next;
}

export const validSeconds = (v) => Number.isInteger(v) && v >= 1 && v <= TIMER_MAX_SECONDS;

// The overlay with every element given its key (its id, or its place).
export function normaliseOverlay(overlay) {
  if (isWebOverlay(overlay)) {
    return {
      ...overlay,
      mode: "web",
      elements: Array.isArray(overlay.elements) ? overlay.elements : [],
    };
  }
  const walk = (list, prefix) => list.map((el, i) => {
    const key = typeof el.id === "string" && ID.test(el.id) ? el.id : `${prefix}${i}`;
    return { ...el, key, ...(Array.isArray(el.elements) && { elements: walk(el.elements, `${key}.`) }) };
  });
  return { ...overlay, elements: walk(overlay?.elements || [], "e") };
}

export function elementByKey(overlay, key) {
  const find = list => { for (const el of list || []) { if (el.key === key) return el; const hit = find(el.elements); if (hit) return hit; } return null; };
  return typeof key === "string" ? find(overlay?.elements) : null;
}

// An element's onClick as a list of automation steps.
export function clickSteps(el) {
  if (!el?.onClick) return [];
  return (Array.isArray(el.onClick) ? el.onClick : [el.onClick]).filter(s => s && typeof s === "object");
}

// Where the overlay sits on screen, from the window bounds and the anchor.
// Returns a rect in the same coordinate space as `bounds`.
export function computeRegion(bounds, overlay = {}, opts = {}) {
  const base = anchorRegion(bounds, overlay, opts);
  const offset = cleanOffset(overlay?.offset);
  return base && offset ? shiftRegion(base, bounds, offset) : base;
}

// `region` moved by `offset`, kept inside `bounds` (as far as it fits).
export function shiftRegion(region, bounds, offset) {
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(v, Math.max(lo, hi)));
  return {
    ...region,
    x: clamp(region.x + offset.x, bounds.x, bounds.x + bounds.width - region.width),
    y: clamp(region.y + offset.y, bounds.y, bounds.y + bounds.height - region.height),
  };
}

// Where the anchor alone puts it.
function anchorRegion(bounds, overlay = {}, { margin = 12, bar = 48 } = {}) {
  if (!bounds) return null;
  const { x, y, width: w, height: h } = bounds;
  const anchor = overlay.anchor || "bottom";
  const room = Math.max(0, w - margin * 2);
  const pw = Math.min(overlay.width || (overlay.wide ? room : 360), room);
  const ph = Math.min(overlay.height || bar, Math.max(0, h - margin * 2));
  switch (anchor) {
    case "fill": return { x, y, width: w, height: h };
    case "top": return { x: x + (w - pw) / 2, y: y + margin, width: pw, height: ph };
    case "bottom": return { x: x + (w - pw) / 2, y: y + h - ph - margin, width: pw, height: ph };
    case "center": return { x: x + (w - pw) / 2, y: y + (h - ph) / 2, width: pw, height: ph };
    case "left": return { x: x + margin, y: y + (h - ph) / 2, width: pw, height: ph };
    case "right": return { x: x + w - pw - margin, y: y + (h - ph) / 2, width: pw, height: ph };
    case "top-left": return { x: x + margin, y: y + margin, width: pw, height: ph };
    case "top-right": return { x: x + w - pw - margin, y: y + margin, width: pw, height: ph };
    case "bottom-left": return { x: x + margin, y: y + h - ph - margin, width: pw, height: ph };
    case "bottom-right": return { x: x + w - pw - margin, y: y + h - ph - margin, width: pw, height: ph };
    default: return { x: x + (w - pw) / 2, y: y + h - ph - margin, width: pw, height: ph };
  }
}

// The payload emitted on on("overlay", payload): everything the overlay window
// needs to draw and anchor, keyed by the handle id so a later "overlay" with
// visible:false (on revert) removes it.
// frontmost: whether the app's window is the one in front (X11 tells; elsewhere
// it is left out), so the shell can keep the overlay off other apps' windows.
export function overlayPayload(handleId, overlay, bounds, { frontmost } = {}) {
  return {
    id: handleId,
    visible: true,
    overlay,
    bounds,
    region: computeRegion(bounds, overlay),
    ...(typeof frontmost === "boolean" && { frontmost }),
  };
}
