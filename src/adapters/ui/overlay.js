// Overlay parts: declarative UI (buttons, panels, text) Morse draws OVER the
// target window. The desktop shell draws it; the ui adapter only emits the part
// plus the target-window bounds through on("overlay", …) and tracks handles so
// revert removes it.
//
// This module is the pure part: validate/normalise an overlay part, and the
// region math that places it relative to the window bounds. No drawing, no
// platform calls — those are ax.js (bounds) and the overlay window.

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
    else for (const [i, el] of o.elements.entries()) {
      if (!el || typeof el !== "object") { bad(`element ${i} is not an object`); continue; }
      if (!OVERLAY_ELEMENTS.includes(el.type)) bad(`element ${i} type must be one of ${OVERLAY_ELEMENTS.join(", ")}`);
    }
  }
  return { ok: errors.length === 0, errors };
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
export function overlayPayload(handleId, overlay, bounds) {
  return {
    id: handleId,
    visible: true,
    overlay,
    bounds,
    region: computeRegion(bounds, overlay),
  };
}
