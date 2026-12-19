// The kit's ComposerPrompt grows with its text through `field-sizing: content`,
// which the system web views don't all do the same way:
// - Safari before 26.2 (WKWebView on macOS 13.3 to 26.1, and older WebKitGTK)
//   has no field-sizing: the prompt stayed one line tall and scrolled.
// - WebKit with field-sizing sizes the box by its text only, not by its
//   placeholder, so a long idea in the placeholder (a narrow overlay over a
//   small window) lost its second line under the box's edge. Chromium sizes an
//   empty box by its placeholder.
// So: where field-sizing is missing, the box is sized to its text here; and,
// in an engine that doesn't size an empty box by its placeholder, it is made
// at least as tall as its placeholder needs. The kit's max-height still caps
// the box; past it, the text scrolls.
//
// The placeholder changes a few dozen times a second while it types its ideas
// (overlay/Composer), so this is kept cheap: the engine is asked once whether it
// sizes by the placeholder itself (then nothing is measured), and the hidden
// copy the placeholder is measured on takes the box's styles only when they
// change, not on every letter.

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
const HIDDEN = "position:fixed;top:0;left:-10000px;visibility:hidden;pointer-events:none;overflow:hidden;resize:none;height:0;min-height:0;max-height:none;field-sizing:fixed";

let mirror: HTMLTextAreaElement | null = null;
/** The styles the mirror has now (COPIED's values and its width), so they're written only when they change. */
let mirrorKey = "";

function hiddenTextarea(css: string) {
  const t = document.createElement("textarea");
  t.rows = 1;
  t.tabIndex = -1;
  t.inert = true;
  t.setAttribute("aria-hidden", "true");
  t.style.cssText = css;
  return t;
}

let byPlaceholder: boolean | null = null;
/**
 * Whether this engine sizes an empty `field-sizing: content` box by its
 * placeholder (Chromium does, WebKit doesn't). Asked once, on two hidden boxes.
 */
export function sizesByPlaceholder(): boolean {
  if (byPlaceholder !== null) return byPlaceholder;
  if (!native || !document.body) return (byPlaceholder = false);
  const css = "position:fixed;top:0;left:-10000px;visibility:hidden;pointer-events:none;width:40px;font:16px/20px sans-serif;padding:0;border:0;field-sizing:content;min-height:0;max-height:none";
  const plain = hiddenTextarea(css);
  const long = hiddenTextarea(css);
  long.placeholder = "a b c d e f g h i j k l m n o p";
  document.body.append(plain, long);
  byPlaceholder = long.offsetHeight > plain.offsetHeight + 1;
  plain.remove();
  long.remove();
  return byPlaceholder;
}

/** The height `el` needs to show its whole placeholder: measured on a hidden copy, so the real box is never touched. */
function placeholderHeight(el: HTMLTextAreaElement, from: CSSStyleDeclaration) {
  if (!mirror) mirror = hiddenTextarea(HIDDEN);
  if (!mirror.isConnected) document.body.append(mirror);
  const width = `${el.getBoundingClientRect().width}px`;
  const values = COPIED.map((p) => from.getPropertyValue(p));
  const key = `${width}|${values.join("|")}`;
  if (key !== mirrorKey) {
    mirrorKey = key;
    const m = mirror.style;
    m.cssText = HIDDEN;
    COPIED.forEach((p, i) => m.setProperty(p, values[i] as string));
    m.width = width;
  }
  if (mirror.value !== el.placeholder) mirror.value = el.placeholder;
  return mirror.scrollHeight + el.offsetHeight - el.clientHeight;
}

/** Sizes `el` to its text, or, while it's empty, to its placeholder. Call it after changing the placeholder by hand. */
export function fit(el: HTMLTextAreaElement) {
  if (!native) {
    const top = el.scrollTop;
    el.style.height = "auto";
    // border-box (the kit's base): the content's height plus the border.
    el.style.height = `${el.scrollHeight + el.offsetHeight - el.clientHeight}px`;
    el.scrollTop = top;
  }
  if (el.value || !el.placeholder || sizesByPlaceholder()) {
    if (el.style.minHeight) el.style.removeProperty("min-height");
    return;
  }
  const from = getComputedStyle(el);
  const cap = Number.parseFloat(from.maxHeight);
  const need = Math.min(placeholderHeight(el, from), Number.isFinite(cap) ? cap : Number.POSITIVE_INFINITY);
  // Compared with the box's own height, without a min-height of ours. That
  // height is the same for every placeholder at one width and font, so it is
  // read once for them (taking ours away to read it), and the box's style is
  // written only when the min-height it needs changes.
  const had = el.style.minHeight;
  const key = `${mirrorKey}|${el.style.height}`;
  if (key !== naturalKey) {
    if (had) el.style.removeProperty("min-height");
    naturalKey = key;
    natural = el.offsetHeight;
    if (had) el.style.minHeight = had;
  }
  const want = need > natural + 0.5 ? `${Math.ceil(need)}px` : "";
  if (want === had) return;
  if (want) el.style.minHeight = want;
  else el.style.removeProperty("min-height");
}

/** The box's height without a min-height of ours, and what it was read for (styles, width, and its own height where Morse sets it). */
let naturalKey = "";
let natural = 0;

/** Keeps a ComposerPrompt sized to its text, or to its placeholder while empty, in every web view. */
export function useGrowToFit(ref: RefObject<HTMLTextAreaElement | null>, value: string, placeholder?: string) {
  useLayoutEffect(() => {
    if (ref.current) fit(ref.current);
  }, [ref, value, placeholder]);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    // A narrower box wraps onto more lines (the overlay follows the app's window).
    let width = el.clientWidth;
    const ro = new ResizeObserver(() => {
      if (el.clientWidth === width) return;
      width = el.clientWidth;
      fit(el);
    });
    ro.observe(el);
    return () => {
      ro.disconnect();
      mirror?.remove();
      mirrorKey = "";
      naturalKey = "";
    };
  }, [ref]);
}
