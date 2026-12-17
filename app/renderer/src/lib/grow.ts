// The kit's ComposerPrompt grows with its text through `field-sizing: content`,
// which the system web views don't all do the same way:
// - Safari before 26.2 (WKWebView on macOS 13.3 to 26.1, and older WebKitGTK)
//   has no field-sizing: the prompt stayed one line tall and scrolled.
// - WebKit with field-sizing sizes the box by its text only, not by its
//   placeholder, so a long idea in the placeholder (a narrow overlay over a
//   small window) lost its second line under the box's edge. Chromium sizes an
//   empty box by its placeholder.
// So: where field-sizing is missing, the box is sized to its text here; and,
// in every engine, an empty box is made at least as tall as its placeholder
// needs (in Chromium it already is, so nothing is set). The kit's max-height
// still caps the box; past it, the text scrolls.

import { useEffect, useLayoutEffect, type RefObject } from "react";

const native = typeof CSS !== "undefined" && typeof CSS.supports === "function" && CSS.supports("field-sizing", "content");

// What decides how the placeholder wraps and how tall its lines are.
const COPIED = [
  "box-sizing", "font-family", "font-size", "font-weight", "font-style", "font-stretch", "font-feature-settings", "font-variation-settings",
  "letter-spacing", "word-spacing", "line-height", "text-transform", "text-indent", "white-space", "word-break", "overflow-wrap", "tab-size", "direction",
  "padding-top", "padding-right", "padding-bottom", "padding-left",
  "border-top-width", "border-right-width", "border-bottom-width", "border-left-width",
  "border-top-style", "border-right-style", "border-bottom-style", "border-left-style",
];

let mirror: HTMLTextAreaElement | null = null;

/** The height `el` needs to show its whole placeholder: measured on a hidden copy, so the real box is never touched. */
function placeholderHeight(el: HTMLTextAreaElement) {
  if (!mirror) {
    mirror = document.createElement("textarea");
    mirror.rows = 1;
    mirror.tabIndex = -1;
    mirror.inert = true;
    mirror.setAttribute("aria-hidden", "true");
  }
  if (!mirror.isConnected) document.body.append(mirror);
  const from = getComputedStyle(el);
  const m = mirror.style;
  m.cssText = "position:fixed;top:0;left:-10000px;visibility:hidden;pointer-events:none;overflow:hidden;resize:none;height:0;min-height:0;max-height:none;field-sizing:fixed";
  for (const p of COPIED) m.setProperty(p, from.getPropertyValue(p));
  m.width = `${el.getBoundingClientRect().width}px`;
  mirror.value = el.placeholder;
  return mirror.scrollHeight + el.offsetHeight - el.clientHeight;
}

function size(el: HTMLTextAreaElement) {
  if (!native) {
    const top = el.scrollTop;
    el.style.height = "auto";
    // border-box (the kit's base): the content's height plus the border.
    el.style.height = `${el.scrollHeight + el.offsetHeight - el.clientHeight}px`;
    el.scrollTop = top;
  }
  el.style.removeProperty("min-height");
  if (el.value || !el.placeholder) return;
  const cap = Number.parseFloat(getComputedStyle(el).maxHeight);
  const need = Math.min(placeholderHeight(el), Number.isFinite(cap) ? cap : Number.POSITIVE_INFINITY);
  if (need > el.offsetHeight + 0.5) el.style.minHeight = `${Math.ceil(need)}px`;
}

/** Keeps a ComposerPrompt sized to its text, or to its placeholder while empty, in every web view. */
export function useGrowToFit(ref: RefObject<HTMLTextAreaElement | null>, value: string, placeholder?: string) {
  useLayoutEffect(() => {
    if (ref.current) size(ref.current);
  }, [ref, value, placeholder]);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    // A narrower box wraps onto more lines (the overlay follows the app's window).
    let width = el.clientWidth;
    const ro = new ResizeObserver(() => {
      if (el.clientWidth === width) return;
      width = el.clientWidth;
      size(el);
    });
    ro.observe(el);
    return () => {
      ro.disconnect();
      mirror?.remove();
    };
  }, [ref]);
}
