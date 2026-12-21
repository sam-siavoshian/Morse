// "Show me": take the person to what a change added.
//
// A mod can say where it is (mod.find: { say, selector, steps }, src/mods/schema.js).
// Morse then points at it in the running app:
//   - a web part's element (find.selector): looked for on the page the person
//     is on, then on the program's other pages the change runs on (another tab
//     or window, brought to the front; never another site's); found, it is
//     scrolled into view and ringed for a moment, in
//     the page itself, by a short script that adds nothing lasting (the ring
//     removes itself; the selector is passed as data, never as code). Open
//     nowhere, find.steps is the way there, on the page in front: open a page of
//     the app ({ go }), click a tab or a menu ({ click }), then it is ringed once
//     it shows;
//   - the buttons and panels Morse draws over the app (ui parts): they pulse,
//     in Morse's own parts window (app/parts.js, parts:pulse).
// Other kinds (native, os, audio, backend) have nothing on screen to point at:
// the overlay shows find.say instead.

export const RING_MS = 2600;

// With an origin (the site the change runs on, as the page list named it):
// the page script does nothing unless the page is still on that site, checked
// in the same evaluation that acts, so a page that moved meanwhile is left alone.
const onSite = (origin) => (origin == null ? "" : `  if (typeof location === "undefined" || location.protocol + "//" + location.host !== ${JSON.stringify(String(origin))}) return { found: false, ok: false, moved: true, error: "the page moved to another site" };
`);
const originOf = (url) => { try { const u = new URL(String(url)); return `${u.protocol}//${u.host}`; } catch { return null; } };

// The page code that finds the element: by selector, also inside open shadow
// roots (bounded). Returns the element, null, or { bad: true } for a selector
// that isn't valid CSS. `sel` is a string literal the caller declared.
const FIND_CODE = `  const find = () => {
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
`;

// The page script: find the element, bring it into view and ring it.
// Returns { found, visible }, or { found: false, error? }; nothing is drawn then.
export function locateSource(selector, { ringMs = RING_MS, origin = null } = {}) {
  return `(() => {
  const sel = ${JSON.stringify(String(selector))};
${onSite(origin)}${FIND_CODE}  const el = find();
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

// A step on the way: click the element (a tab, a menu button), once it shows.
// Returns { found }, or { found: false, error? } with nothing clicked.
export function clickSource(selector, { origin = null } = {}) {
  return `(() => {
  const sel = ${JSON.stringify(String(selector))};
${onSite(origin)}${FIND_CODE}  const el = find();
  if (!el || el.bad) return { found: false, ...(el && el.bad ? { error: "not a valid CSS selector" } : {}) };
  try { el.scrollIntoView({ block: "center", inline: "nearest" }); } catch (e) {}
  if (typeof el.click !== "function") return { found: false, error: "not something to click" };
  el.click();
  return { found: true };
})()`;
}

// A step on the way: open another page of the same app (a path, or a full
// address on the same site). Another site, another scheme (javascript:, data:)
// or, for a local file, one outside the page's own folder is refused.
// Returns { ok, same? } or { ok: false, error }.
export function goSource(to, { origin = null } = {}) {
  return `(() => {
  const to = ${JSON.stringify(String(to))};
${onSite(origin)}
  let u;
  try { u = new URL(to, location.href); } catch (e) { return { ok: false, error: "not an address" }; }
  if (u.protocol !== location.protocol || u.host !== location.host) return { ok: false, error: "only a page of this app" };
  if (u.protocol === "file:" && !u.pathname.startsWith(location.pathname.replace(/[^/]*$/, ""))) return { ok: false, error: "only a page of this app" };
  if (u.href === location.href) return { ok: true, same: true };
  location.assign(u.href);
  return { ok: true };
})()`;
}

const READY_SOURCE = `(() => ({ ready: document.readyState === "complete" }))()`;

export const STEP_WAIT_MS = 4000;
export const FIND_STEPS_RUN_MAX = 4;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The ids of the web parts a transaction applied: the pages they run on are the change's own. */
export function webIdsOf(tx) {
  const ids = new Set();
  for (const p of tx?.parts || []) {
    if (p?.adapter !== "web" || !p.handle) continue;
    if (typeof p.handle.id === "string") ids.add(p.handle.id);
    for (const x of Array.isArray(p.handle.ids) ? p.handle.ids : []) if (typeof x === "string") ids.add(x.split("#")[0]);
  }
  return ids;
}

/** The overlay ids a transaction drew (its ui parts), for the parts window to pulse. */
export function overlayIdsOf(tx) {
  return (tx?.parts || []).filter((p) => p?.adapter === "ui" && typeof p.handle?.id === "string").map((p) => p.handle.id);
}

/**
 * Point at a mod in the running app.
 * mod: { find?, parts }, tx: its applied transaction, sessions: { web? },
 * pulse(overlayIds): Morse's own parts pulse.
 * timeoutMs: the most one page may take to answer; waitMs: the most a step's
 * page, and then the element, may take to show.
 * -> { shown: "web"|"overlay"|null, found?, error?, say? }
 */
export async function showMod({ mod, tx, sessions, pulse = () => {}, timeoutMs = 2000, waitMs = STEP_WAIT_MS }) {
  const say = mod?.find?.say;
  const out = { shown: null, ...(say && { say }) };
  const selector = mod?.find?.selector;
  const web = sessions?.web;
  if (selector && web && typeof web.inspect === "function" && (mod.parts || []).some((p) => p?.kind === "web")) {
    const r = await showOnWeb({ web, selector, steps: mod.find.steps, partIds: webIdsOf(tx), timeoutMs, waitMs });
    out.found = !!r.found;
    if (r.error) out.error = String(r.error);
    if (out.found) out.shown = "web";
  }
  const ids = overlayIdsOf(tx);
  if (ids.length) {
    pulse(ids);
    out.shown ??= "overlay";
  }
  return out;
}

// One page script, through the adapter's own eval (its page checks apply), on
// `page` (an id; none: the page the person is on). Its value, or null when the
// page didn't answer in time or the call failed.
async function evalOn(web, page, expression, timeoutMs) {
  let timer;
  const r = await Promise.race([
    Promise.resolve().then(() => web.inspect({ what: "eval", expression, awaitPromise: false, ...(page && { page }) })).catch(() => null),
    new Promise((resolve) => { timer = setTimeout(() => resolve(null), timeoutMs); }),
  ]).finally(() => clearTimeout(timer));
  const v = r && typeof r === "object" ? r.value : null;
  return v && typeof v === "object" ? v : null;
}

// The pages the change runs on now (its web parts are live there: the element
// it added can be nowhere else), that Morse may script: the one in front first.
// Never another site's tab: Show me looks, clicks and opens pages only where
// the change's own code runs. An adapter without a page list (a test double):
// null, the page in front only. A list that failed or didn't come: none (fail
// closed: nothing is done to any page).
export const PAGES_WAIT_MS = 5000;
async function pagesOf(web, partIds, timeoutMs) {
  if (typeof web.pages !== "function") return null;
  let timer;
  const r = await Promise.race([
    Promise.resolve().then(() => web.pages()).catch(() => null),
    new Promise((resolve) => { timer = setTimeout(() => resolve(null), Math.max(timeoutMs, PAGES_WAIT_MS)); }),
  ]).finally(() => clearTimeout(timer));
  if (!Array.isArray(r?.pages)) return [];
  const ok = r.pages.filter((p) => p && typeof p.id === "string" && (p.type === "page" || p.type === "webview") && p.access === "write"
    && Array.isArray(p.running) && p.running.some((id) => partIds.has(id)) && originOf(p.url));
  return [...ok.filter((p) => p.current), ...ok.filter((p) => !p.current)].slice(0, 30);
}

// Ask until `done(value)`, at most waitMs. The last value (null: no answer).
async function waitFor(ask, done, waitMs) {
  const until = Date.now() + waitMs;
  for (let gap = 100; ; gap = Math.min(gap * 2, 400)) {
    const v = await ask();
    if (done(v) || Date.now() + gap > until) return v;
    await sleep(gap);
  }
}

async function showOnWeb({ web, selector, steps, partIds, timeoutMs, waitMs }) {
  // Open somewhere already: the page in front, then another tab or window.
  // An adapter that can't list its pages: the page in front only, and no way there.
  const pages = await pagesOf(web, partIds, timeoutMs);
  const originFor = new Map((pages || []).map((p) => [p.id, originOf(p.url)]));
  const ring = (page) => evalOn(web, page, locateSource(selector, { origin: page ? originFor.get(page) : null }), timeoutMs);
  for (const p of pages || [null]) {
    const v = await ring(p?.id);
    if (v?.error && !v.moved) return { found: false, error: v.error }; // a selector that isn't valid is bad on every page
    if (!v?.found) continue;
    if (p && !p.current && typeof web.program === "function") await web.program({ kind: "focus", page: p.id }).catch(() => {});
    return { found: true };
  }
  // Open nowhere: the way there, on the change's page in front (another page of
  // the same site only: goSource), as long as the change still runs there.
  const way = Array.isArray(steps) ? steps.slice(0, FIND_STEPS_RUN_MAX) : [];
  const page = pages?.[0]?.id;
  if (!way.length || !page) return { found: false };
  const origin = originFor.get(page);
  const stillOurs = async () => ((await pagesOf(web, partIds, timeoutMs)) || []).some((p) => p.id === page && originOf(p.url) === origin);
  for (const step of way) {
    if (typeof step?.go === "string") {
      const v = await evalOn(web, page, goSource(step.go, { origin }), timeoutMs);
      if (!v?.ok) return { found: false, error: `couldn't open ${step.go}${v?.error ? `: ${v.error}` : ""}` };
      if (!v.same) {
        await sleep(250); // the page it was on goes first
        await waitFor(() => evalOn(web, page, READY_SOURCE, timeoutMs), (r) => r?.ready === true, waitMs);
        // The new page is outside where the change runs: nothing more is done there.
        if (!(await stillOurs())) return { found: false, error: `the change doesn't run on ${step.go}` };
      }
    } else if (typeof step?.click === "string") {
      if (!(await stillOurs())) return { found: false, error: "the page left where the change runs" };
      const v = await waitFor(() => evalOn(web, page, clickSource(step.click, { origin }), timeoutMs), (r) => !!(r?.found || r?.error), waitMs);
      if (!v?.found) return { found: false, error: `couldn't find ${step.click} to click${v?.error ? `: ${v.error}` : ""}` };
      await sleep(150); // what it opens has a moment to show
    }
  }
  const v = await waitFor(() => ring(page), (r) => !!(r?.found || r?.error), waitMs);
  return { found: !!v?.found, ...(v?.error && { error: v.error }) };
}
