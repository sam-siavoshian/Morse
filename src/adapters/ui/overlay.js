// Overlay parts: declarative UI (buttons, panels, text) Morse draws OVER the
// target window. The desktop shell draws it; the ui adapter only emits the part
// plus the target-window bounds through on("overlay", …) and tracks handles so
// revert removes it.
//
// This module is the pure part: validate/normalise an overlay part, and the
// region math that places it relative to the window bounds. No drawing, no
// platform calls — those are ax.js (bounds) and the overlay window.
//
// An overlay: { anchor?, width?, height?, wide?, title?, elements:[element] }
// An element: { type, id?, label?, text?, icon?, tone?, checked?, elements?, onClick? }
//   type      button | panel | text | label | toggle | group  (panel and group hold `elements`)
//   id        a name for it (letters, digits, . _ -); else its place, "e0", "e1.2"
//   onClick   what a click does: one ui automation step, or a list of them,
//             each { kind: press|setValue|focus|type|key, selector?|path?|element?, role?, value? }
//             run by the ui adapter on the app itself. Every click is also
//             reported as a "click" event, so other parts of the mod can act on it.

import { ACTION_KINDS } from "./ax.js";

export const OVERLAY_ELEMENTS = ["button", "panel", "text", "label", "toggle", "group"];
export const ANCHORS = ["top", "bottom", "left", "right", "center", "fill", "top-left", "top-right", "bottom-left", "bottom-right"];

// { ok, errors } for one overlay part: { kind:"ui", overlay:{ anchor?, elements:[…] } }.
export function validateOverlayPart(part) {
  const errors = [];
  const bad = m => errors.push(m);
  if (!part || part.kind !== "ui") bad('overlay part kind must be "ui"');
  const o = part?.overlay;
  if (!o || typeof o !== "object") bad("ui overlay part needs an `overlay` object");
  else {
    if (o.anchor && !ANCHORS.includes(o.anchor)) bad(`overlay.anchor must be one of ${ANCHORS.join(", ")}`);
    for (const k of ["width", "height"]) if (o[k] != null && !(Number.isFinite(o[k]) && o[k] > 0)) bad(`overlay.${k} must be a positive number`);
    if (!Array.isArray(o.elements) || o.elements.length === 0) bad("overlay.elements must be a non-empty array");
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
        const where = Array.isArray(st.path) || typeof st.element === "string" || typeof st.selector === "string";
        if (!where && kind !== "type" && kind !== "key") bad(`${at} onClick needs the app control: selector, path or element`);
      }
    }
  }
}

// The overlay with every element given its key (its id, or its place).
export function normaliseOverlay(overlay) {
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
export function computeRegion(bounds, overlay = {}, { margin = 12, bar = 48 } = {}) {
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
