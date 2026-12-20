// "Show me": take the person to what a change added.
//
// A mod can say where it is (mod.find: { say, selector }, src/mods/schema.js).
// Morse then points at it in the running app:
//   - a web part's element (find.selector): scrolled into view and ringed for a
//     moment, in the page itself, by a short script that adds nothing lasting
//     (the ring removes itself; the selector is passed as data, never as code);
//   - the buttons and panels Morse draws over the app (ui parts): they pulse,
//     in Morse's own parts window (app/parts.js, parts:pulse).
// Other kinds (native, os, audio, backend) have nothing on screen to point at:
// the overlay shows find.say instead.

export const RING_MS = 2600;

// The page script: find the element (also inside open shadow roots, bounded),
// bring it into view and ring it. Returns { found, visible }.
export function locateSource(selector, { ringMs = RING_MS } = {}) {
  return `(() => {
  const sel = ${JSON.stringify(String(selector))};
  const find = () => {
    try { const hit = document.querySelector(sel); if (hit) return hit; } catch (e) { return { bad: true }; }
    const roots = [document.documentElement];
    let seen = 0;
    while (roots.length && seen < 20000) {
      const root = roots.shift();
      const walker = document.createTreeWalker(root, 1);
      for (let n = walker.currentNode; n && seen < 20000; n = walker.nextNode()) {
        seen++;
        if (n.shadowRoot) {
          const hit = n.shadowRoot.querySelector(sel);
          if (hit) return hit;
          for (const c of n.shadowRoot.children) roots.push(c);
        }
      }
    }
    return null;
  };
  const el = find();
  if (!el || el.bad) return { found: false, ...(el && el.bad ? { error: "not a valid CSS selector" } : {}) };
  const reduce = !!(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches);
  try { el.scrollIntoView({ block: "center", inline: "nearest", behavior: reduce ? "auto" : "smooth" }); } catch (e) {}
  const old = document.getElementById("__morse_find_ring");
  if (old) old.remove();
  const ring = document.createElement("div");
  ring.id = "__morse_find_ring";
  ring.setAttribute("aria-hidden", "true");
  const s = ring.style;
  s.position = "fixed"; s.pointerEvents = "none"; s.zIndex = "2147483647"; s.boxSizing = "border-box";
  s.border = "3px solid rgb(10, 132, 255)"; s.borderRadius = "10px";
  s.boxShadow = "0 0 0 4px rgba(10, 132, 255, 0.25)";
  s.transition = reduce ? "none" : "opacity 200ms ease-out";
  (document.body || document.documentElement).appendChild(ring);
  const until = Date.now() + ${Number(ringMs)};
  const place = () => {
    if (!ring.isConnected) return;
    const r = el.getBoundingClientRect();
    s.left = (r.left - 6) + "px"; s.top = (r.top - 6) + "px"; s.width = (r.width + 12) + "px"; s.height = (r.height + 12) + "px";
    if (!reduce) s.opacity = String(0.55 + 0.45 * Math.abs(Math.cos((until - Date.now()) / 260)));
    if (Date.now() < until) requestAnimationFrame(place); else ring.remove();
  };
  place();
  setTimeout(() => ring.remove(), ${Number(ringMs) + 500});
  const r = el.getBoundingClientRect();
  return { found: true, visible: r.width > 0 && r.height > 0 };
})()`;
}

/** The overlay ids a transaction drew (its ui parts), for the parts window to pulse. */
export function overlayIdsOf(tx) {
  return (tx?.parts || []).filter((p) => p?.adapter === "ui" && typeof p.handle?.id === "string").map((p) => p.handle.id);
}

/**
 * Point at a mod in the running app.
 * mod: { find?, parts }, tx: its applied transaction, sessions: { web? },
 * pulse(overlayIds): Morse's own parts pulse.
 * -> { shown: "web"|"overlay"|null, found?, error?, say? }
 */
export async function showMod({ mod, tx, sessions, pulse = () => {}, timeoutMs = 2000 }) {
  const say = mod?.find?.say;
  const out = { shown: null, ...(say && { say }) };
  const selector = mod?.find?.selector;
  const web = sessions?.web;
  if (selector && web && typeof web.inspect === "function" && (mod.parts || []).some((p) => p?.kind === "web")) {
    let timer;
    // Through the adapter's own eval (its page checks apply), on the page the person is looking at.
    const r = await Promise.race([
      Promise.resolve(web.inspect({ what: "eval", expression: locateSource(selector), awaitPromise: false })).catch(() => null),
      new Promise((resolve) => { timer = setTimeout(() => resolve(null), timeoutMs); }),
    ]).finally(() => clearTimeout(timer));
    const v = r && typeof r === "object" ? r.value : null;
    out.found = !!v?.found;
    if (v?.error) out.error = String(v.error);
    if (out.found) out.shown = "web";
  }
  const ids = overlayIdsOf(tx);
  if (ids.length) {
    pulse(ids);
    out.shown ??= "overlay";
  }
  return out;
}
