// "Show me": after a preview Morse takes the person to what was added, and the
// overlay's Show me button does it again (src/service/find.js). People used to
// get a feature and not know where it was.
import { tempDir } from "../helpers/home.js";
import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import path from "node:path";
import { locateSource, clickSource, goSource, showMod, overlayIdsOf, webIdsOf, RING_MS } from "../../src/service/find.js";
import { createMod, validateMod, normalizeFind, FIND_SAY_MAX, FIND_STEPS_MAX } from "../../src/mods/schema.js";
import { createSessionManager } from "../../src/service/sessions.js";
import { createAttachments } from "../../src/service/attach.js";
import { createSettings } from "../../src/service/settings.js";
import { createToolHandlers } from "../../src/agent/bridge.js";
import { TOOL_DEFS } from "../../src/agent/tools.js";
import { fakeComposition, fakeTarget } from "./fakes.js";

// ---- the page script, in a small fake page ----------------------------------

function fakePage({ match = null, shadowMatch = null, badSelector = false, reduce = false } = {}) {
  const added = [];
  const timers = [];
  const frames = [];
  let now = 1000;
  const rect = { left: 10, top: 20, width: 100, height: 30 };
  const element = (extra = {}) => ({ scrolled: null, scrollIntoView(o) { this.scrolled = o; }, getBoundingClientRect: () => rect, ...extra });
  const target = match ? element() : null;
  const shadowTarget = shadowMatch ? element() : null;
  const host = shadowMatch ? { shadowRoot: { querySelector: () => shadowTarget, children: [] } } : {};
  const document = {
    documentElement: {},
    body: { appendChild(n) { n.isConnected = true; added.push(n); } },
    querySelector(sel) { if (badSelector) throw new SyntaxError("bad"); return sel === match ? target : null; },
    getElementById: (id) => added.find((n) => n.id === id && n.isConnected) || null,
    createElement: () => ({ style: {}, isConnected: false, setAttribute() {}, remove() { this.isConnected = false; } }),
    // One element under the root: the shadow host when there is one.
    createTreeWalker: () => { const nodes = [host]; let i = 0; return { currentNode: nodes[0], nextNode: () => nodes[++i] || null }; },
  };
  const window = { matchMedia: () => ({ matches: reduce }) };
  const ctx = vm.createContext({
    document, window, Date: { now: () => now },
    requestAnimationFrame: (fn) => frames.push(fn),
    setTimeout: (fn, ms) => timers.push({ fn, ms }),
    Math, String,
  });
  return { ctx, added, timers, frames, target, shadowTarget, advance(ms) { now += ms; } };
}

test("the page script finds the element, scrolls it into view and rings it, then the ring goes", () => {
  const page = fakePage({ match: "[data-morse-summary]" });
  const r = vm.runInContext(locateSource("[data-morse-summary]"), page.ctx);
  assert.deepEqual({ ...r }, { found: true, visible: true });
  assert.equal(page.target.scrolled.block, "center");
  assert.equal(page.target.scrolled.behavior, "smooth");
  assert.equal(page.added.length, 1);
  const ring = page.added[0];
  assert.equal(ring.id, "__morse_find_ring");
  assert.equal(ring.style.pointerEvents, "none", "the ring never takes a click from the app");
  assert.equal(ring.style.left, "4px");
  assert.equal(ring.style.width, "112px");
  // It follows the element until its time is up, then removes itself.
  page.advance(RING_MS + 1);
  page.frames.at(-1)();
  assert.equal(ring.isConnected, false);
  assert.ok(page.timers.some((t) => t.ms === RING_MS + 500), "and a backstop timer");
});

test("the page script: a selector is data, never code; not found, a bad selector and a shadow root", () => {
  // A selector that tries to break out of the string stays a string.
  const evil = `"]); globalThis.pwned = 1; ("`;
  const page = fakePage();
  const r = vm.runInContext(locateSource(evil), page.ctx);
  assert.equal(r.found, false);
  assert.equal(page.ctx.pwned, undefined);
  assert.equal(page.added.length, 0, "nothing drawn when nothing was found");

  assert.deepEqual({ ...vm.runInContext(locateSource("a[["), fakePage({ badSelector: true }).ctx) }, { found: false, error: "not a valid CSS selector" });

  const sh = fakePage({ shadowMatch: true });
  assert.equal(vm.runInContext(locateSource(".in-shadow"), sh.ctx).found, true);
  assert.ok(sh.shadowTarget.scrolled, "found inside an open shadow root");

  const calm = fakePage({ match: "#x", reduce: true });
  vm.runInContext(locateSource("#x"), calm.ctx);
  assert.equal(calm.target.scrolled.behavior, "auto", "reduced motion: no smooth scroll");
  assert.equal(calm.added[0].style.transition, "none");
});

// ---- showMod ------------------------------------------------------------------

test("showMod: web parts are located on the page through the adapter's own eval; ui parts pulse", async () => {
  const asked = [];
  const web = { inspect: async (q) => { asked.push(q); return { value: { found: true, visible: true } }; } };
  const mod = { find: { say: "Top right", selector: "#sum" }, parts: [{ kind: "web", js: "1" }] };
  assert.deepEqual(await showMod({ mod, sessions: { web } }), { shown: "web", say: "Top right", found: true });
  const evals = asked.filter((q) => q.what === "eval");
  assert.equal(evals.length, 1);
  assert.match(evals[0].expression, /"#sum"/);
  assert.equal(evals[0].page, undefined, "the adapter can't list its pages: the page in front");

  // Not found: said, so the agent fixes the selector.
  const miss = { inspect: async () => ({ value: { found: false, error: "not a valid CSS selector" } }) };
  assert.deepEqual(await showMod({ mod, sessions: { web: miss } }), { shown: null, say: "Top right", found: false, error: "not a valid CSS selector" });

  // A page that never answers doesn't hold the run, nor does a way there that never shows.
  const stuck = { inspect: () => new Promise(() => {}) };
  const t0 = Date.now();
  assert.equal((await showMod({ mod, sessions: { web: stuck }, timeoutMs: 50 })).found, false);
  const lost = { ...mod, find: { ...mod.find, steps: [{ click: "#menu" }] } };
  assert.equal((await showMod({ mod: lost, sessions: { web: stuck }, timeoutMs: 50, waitMs: 200 })).found, false);
  assert.ok(Date.now() - t0 < 1500);

  // No web part, or no selector: the page isn't touched.
  let touched = 0;
  const spy = { inspect: async () => { touched++; return {}; } };
  await showMod({ mod: { find: { selector: "#a" }, parts: [{ kind: "native" }] }, sessions: { web: spy } });
  await showMod({ mod: { find: { say: "x" }, parts: [{ kind: "web" }] }, sessions: { web: spy } });
  assert.equal(touched, 0);

  // ui parts: Morse draws them, so they pulse.
  const pulsed = [];
  const tx = { parts: [{ adapter: "ui", handle: { id: "ov1" } }, { adapter: "web", handle: { id: "w1" } }] };
  assert.deepEqual(overlayIdsOf(tx), ["ov1"]);
  const r = await showMod({ mod: { parts: [{ kind: "ui" }] }, tx, pulse: (ids) => pulsed.push(ids) });
  assert.equal(r.shown, "overlay");
  assert.deepEqual(pulsed, [["ov1"]]);
  assert.deepEqual(await showMod({ mod: { parts: [{ kind: "audio" }] } }), { shown: null });
});

// ---- every page, and the way there -------------------------------------------------

// A program with pages; `has(page)` says whether the element is on it now.
function program({ pages, has, script = () => null }) {
  const asked = [];
  const focused = [];
  const web = {
    async pages() { return { pages: typeof pages === "function" ? pages() : pages }; },
    async inspect(q) {
      asked.push({ page: q.page ?? null, expression: q.expression });
      const custom = script(q);
      if (custom !== null) return { value: custom };
      return { value: has(q.page ?? null) ? { found: true, visible: true } : { found: false } };
    },
    async program(a) { focused.push(a); return { ok: true }; },
  };
  return { web, asked, focused };
}
// The change's web part is w1; it runs on chat.example's pages, not the bank's.
const TX = { parts: [{ adapter: "web", handle: { id: "w1", ids: ["w1#css", "w1#js"] } }] };
// `running`: the parts live on the page now (set up there, and its address still where they run).
const PAGES = [
  { id: "inbox", type: "page", access: "write", current: true, url: "https://chat.example/inbox", parts: ["w1"], running: ["w1"] },
  { id: "bank", type: "page", access: "write", url: "https://bank.example/", parts: ["w1", "other"], running: ["other"] },
  { id: "devtools", type: "page", access: "none", url: "devtools://x", parts: ["w1"], running: ["w1"] },
  { id: "worker", type: "service_worker", access: "write", url: "https://chat.example/sw.js", running: ["w1"] },
  { id: "settings", type: "page", access: "write", url: "https://chat.example/settings", parts: ["w1"], running: ["w1"] },
];

test("showMod: open in another tab, Morse looks there too and brings that tab to the front", async () => {
  const mod = { find: { say: "Settings, top", selector: "#sum" }, parts: [{ kind: "web", js: "1" }] };
  const { web, asked, focused } = program({ pages: PAGES, has: (page) => page === "settings" || page === "bank" });
  assert.deepEqual(await showMod({ mod, tx: TX, sessions: { web } }), { shown: "web", say: "Settings, top", found: true });
  assert.deepEqual(asked.map((a) => a.page), ["inbox", "settings"], "the page in front first; only the change's own pages Morse may script, never another site's tab");
  assert.deepEqual([...webIdsOf(TX)], ["w1"]);
  assert.deepEqual(focused, [{ kind: "focus", page: "settings" }]);

  // On the page in front: nothing else is touched.
  const front = program({ pages: PAGES, has: (page) => page === "inbox" });
  assert.equal((await showMod({ mod, tx: TX, sessions: { web: front.web } })).found, true);
  assert.deepEqual(front.asked.map((a) => a.page), ["inbox"]);
  assert.deepEqual(front.focused, []);
});

test("showMod: open nowhere, Morse follows the way there on the page in front, then rings it", async () => {
  const done = [];
  let here = "inbox", menuOpen = false;
  const { web, asked } = program({
    pages: PAGES,
    has: () => here === "settings" && menuOpen,
    script: (q) => {
      if (q.expression.includes("location.assign")) { done.push("go"); here = "settings"; return { ok: true }; }
      if (q.expression.includes("readyState")) return { ready: true };
      if (q.expression.includes("el.click()")) { if (here !== "settings") return { found: false }; done.push("click"); menuOpen = true; return { found: true }; }
      return null;
    },
  });
  const mod = { find: { say: "Settings, under More", selector: "#sum", steps: [{ go: "/settings" }, { click: "#more" }] }, parts: [{ kind: "web", js: "1" }] };
  assert.deepEqual(await showMod({ mod, tx: TX, sessions: { web } }), { shown: "web", say: "Settings, under More", found: true });
  assert.deepEqual(done, ["go", "click"]);
  assert.ok(asked.slice(2).every((a) => a.page === "inbox"), "the way there is on the page in front");
  assert.match(asked.find((a) => a.expression.includes("location.assign")).expression, /"\/settings"/);

  // A step that can't be done: said, so the agent fixes it; nothing after it runs.
  const stuck = program({ pages: PAGES, has: () => false, script: (q) => (q.expression.includes("el.click()") ? { found: false } : q.expression.includes("location.assign") ? { ok: false, error: "only a page of this app" } : null) });
  const away = { ...mod, find: { ...mod.find, steps: [{ go: "https://elsewhere.example/" }, { click: "#more" }] } };
  assert.deepEqual(await showMod({ mod: away, tx: TX, sessions: { web: stuck.web }, waitMs: 100 }), { shown: null, say: "Settings, under More", found: false, error: "couldn't open https://elsewhere.example/: only a page of this app" });
  assert.ok(!stuck.asked.some((a) => a.expression.includes("el.click()")));
  const noMenu = { ...mod, find: { ...mod.find, steps: [{ click: "#more" }] } };
  const t0 = Date.now();
  assert.deepEqual(await showMod({ mod: noMenu, tx: TX, sessions: { web: stuck.web }, waitMs: 300 }), { shown: null, say: "Settings, under More", found: false, error: "couldn't find #more to click" });
  assert.ok(Date.now() - t0 < 1500, "it waits for the element a while, not forever");

  // A page the change doesn't run on after the step: nothing more is done there.
  let left = false;
  const off = program({
    pages: () => PAGES.map((p) => (p.id === "inbox" && left ? { ...p, running: [] } : p)),
    has: () => false,
    script: (q) => (q.expression.includes("location.assign") ? ((left = true), { ok: true }) : q.expression.includes("readyState") ? { ready: true } : q.expression.includes("el.click()") ? { found: true } : null),
  });
  assert.deepEqual(await showMod({ mod, tx: TX, sessions: { web: off.web }, waitMs: 100 }), { shown: null, say: "Settings, under More", found: false, error: "the change doesn't run on /settings" });
  assert.ok(!off.asked.some((a) => a.expression.includes("el.click()")), "no click on a page that isn't the change's");

  // No page of the change's open (only another site's): nothing is clicked or opened anywhere.
  const elsewhere = program({ pages: PAGES.filter((p) => p.id === "bank"), has: () => true, script: () => null });
  assert.deepEqual(await showMod({ mod, tx: TX, sessions: { web: elsewhere.web }, waitMs: 100 }), { shown: null, say: "Settings, under More", found: false });
  assert.deepEqual(elsewhere.asked, [], "the bank page had the part set up once, but it doesn't run there: never touched");

  // The page list failed: fail closed, no page is touched.
  const broken = program({ pages: PAGES, has: () => true });
  broken.web.pages = async () => { throw new Error("gone"); };
  assert.deepEqual(await showMod({ mod, tx: TX, sessions: { web: broken.web } }), { shown: null, say: "Settings, under More", found: false });
  assert.deepEqual(broken.asked, []);

  // Each page script carries the site it may act on.
  const ours = program({ pages: PAGES, has: (page) => page === "inbox" });
  await showMod({ mod, tx: TX, sessions: { web: ours.web } });
  assert.match(ours.asked[0].expression, /"https:\/\/chat\.example"/);
});

test("the way there: another page of the same app only; a click on the element named, as data", () => {
  const page = (href) => {
    const u = new URL(href);
    const location = { href: u.href, protocol: u.protocol, host: u.host, pathname: u.pathname, assigned: null, assign(x) { this.assigned = x; } };
    return { location, ctx: vm.createContext({ location, URL }) };
  };
  const go = (href, to) => { const p = page(href); return { r: { ...vm.runInContext(goSource(to), p.ctx) }, to: p.location.assigned }; };
  assert.deepEqual(go("https://chat.example/inbox", "/settings"), { r: { ok: true }, to: "https://chat.example/settings" });
  assert.deepEqual(go("https://chat.example/inbox", "#/settings"), { r: { ok: true }, to: "https://chat.example/inbox#/settings" });
  assert.deepEqual(go("https://chat.example/inbox", "https://chat.example/inbox"), { r: { ok: true, same: true }, to: null });
  for (const bad of ["https://evil.example/", "javascript:alert(1)", "data:text/html,x", "http://chat.example/settings", "//evil.example/x"]) {
    assert.deepEqual(go("https://chat.example/inbox", bad), { r: { ok: false, error: "only a page of this app" }, to: null }, bad);
  }
  assert.deepEqual(go("file:///Applications/Chat.app/ui/index.html", "settings.html").r, { ok: true });
  assert.deepEqual(go("file:///Applications/Chat.app/ui/index.html", "/etc/passwd"), { r: { ok: false, error: "only a page of this app" }, to: null }, "a local file outside the page's folder");
  const evil = `"); globalThis.pwned = 1; ("`;
  const p = page("https://chat.example/inbox");
  vm.runInContext(goSource(evil), p.ctx);
  assert.equal(p.ctx.pwned, undefined, "an address is data, never code");

  // With the site it may act on: a page that moved to another site is left alone.
  const moved = fakePage({ match: "#x" });
  moved.ctx.location = { protocol: "https:", host: "bank.example" };
  assert.deepEqual({ ...vm.runInContext(locateSource("#x", { origin: "https://chat.example" }), moved.ctx) }, { found: false, ok: false, moved: true, error: "the page moved to another site" });
  assert.equal(moved.added.length, 0, "no ring drawn there");
  assert.equal(moved.target.scrolled, null);
  const still = page("https://chat.example/inbox");
  assert.equal(vm.runInContext(goSource("/settings", { origin: "https://chat.example" }), still.ctx).ok, true);
  const gone = page("https://bank.example/");
  assert.equal(vm.runInContext(goSource("/settings", { origin: "https://chat.example" }), gone.ctx).ok, false);
  assert.equal(gone.location.assigned, null);
  const clickMoved = fakePage({ match: "#more" });
  clickMoved.ctx.location = { protocol: "https:", host: "bank.example" };
  let pressed = 0;
  clickMoved.target.click = () => { pressed++; };
  assert.equal(vm.runInContext(clickSource("#more", { origin: "https://chat.example" }), clickMoved.ctx).found, false);
  assert.equal(pressed, 0);

  // A click: on the element named, once; nothing when it isn't there.
  const fp = fakePage({ match: "#more" });
  let clicks = 0;
  fp.target.click = () => { clicks++; };
  assert.deepEqual({ ...vm.runInContext(clickSource("#more"), fp.ctx) }, { found: true });
  assert.equal(clicks, 1);
  assert.deepEqual({ ...vm.runInContext(clickSource("#other"), fp.ctx) }, { found: false });
  assert.deepEqual({ ...vm.runInContext(clickSource("a[["), fakePage({ badSelector: true }).ctx) }, { found: false, error: "not a valid CSS selector" });
  vm.runInContext(clickSource(evil), fp.ctx);
  assert.equal(fp.ctx.pwned, undefined);
});

// ---- the mod keeps where it is ----------------------------------------------------

test("a mod's find: kept short and plain, checked on save and import", () => {
  assert.equal(normalizeFind(null), undefined);
  assert.equal(normalizeFind({ say: "  ", selector: "" }), undefined);
  assert.deepEqual(normalizeFind({ say: " In the\n top bar ", selector: "#a", extra: "dropped" }), { say: "In the top bar", selector: "#a" });
  assert.equal(normalizeFind({ say: "x".repeat(500) }).say.length, FIND_SAY_MAX);
  const mod = createMod({ title: "t", parts: [{ kind: "web", css: "a{}" }], find: { say: "Top bar" } });
  assert.deepEqual(mod.find, { say: "Top bar" });
  assert.ok(validateMod(mod).ok);
  assert.equal("find" in createMod({ title: "t", parts: [{ kind: "web", css: "a{}" }] }), false);
  // An imported mod with a bad find is refused.
  assert.ok(!validateMod({ ...mod, find: "top" }).ok);
  assert.ok(!validateMod({ ...mod, find: { say: 5 } }).ok);
  assert.ok(!validateMod({ ...mod, find: { selector: "a".repeat(301) } }).ok);

  // The way there: at most a few steps, each { go } or { click }; nothing else kept.
  assert.deepEqual(normalizeFind({ selector: "#a", steps: [{ go: " /settings " }, { click: "#more" }, { go: "/x", click: "#y" }, { run: "x" }, "go", { click: "" }] }),
    { selector: "#a", steps: [{ go: "/settings" }, { click: "#more" }] });
  assert.equal(normalizeFind({ selector: "#a", steps: Array.from({ length: 9 }, (_, i) => ({ click: `#s${i}` })) }).steps.length, FIND_STEPS_MAX);
  assert.deepEqual(normalizeFind({ say: "Top bar", steps: [{ go: "/x" }] }), { say: "Top bar" }, "without an element to show, no way there");
  const way = createMod({ title: "t", parts: [{ kind: "web", css: "a{}" }], find: { say: "Settings", selector: "#a", steps: [{ go: "/settings" }] } });
  assert.deepEqual(way.find.steps, [{ go: "/settings" }]);
  assert.ok(validateMod(way).ok);
  for (const steps of ["go", [{ go: 5 }], [{ go: "/x", click: "#y" }], [{ eval: "x" }], [{ click: "" }], Array.from({ length: 5 }, () => ({ go: "/x" }))]) {
    assert.ok(!validateMod({ ...way, find: { ...way.find, steps } }).ok, JSON.stringify(steps));
  }
});

// ---- the agent's tool --------------------------------------------------------------

test("mod_preview takes find and passes it on; the tool says what it's for", async () => {
  const def = TOOL_DEFS.find((t) => t.name === "mod_preview");
  assert.deepEqual(Object.keys(def.inputSchema.properties.find.properties), ["say", "selector", "steps"]);
  const got = [];
  const h = createToolHandlers({ workspace: tempDir("morse-ws-"), mods: { preview: async (parts, meta) => { got.push(meta); return { handle: "p1", find: { shown: "web", found: true } }; } } });
  const r = await h.mod_preview({ parts: [{ kind: "web", css: "a{}" }], find: { say: "Top bar", selector: "#a" } });
  assert.deepEqual(got[0], { find: { say: "Top bar", selector: "#a" } });
  assert.equal(r.find.found, true, "the agent hears whether Morse found it");
  await h.mod_preview({ parts: [{ kind: "web", css: "a{}" }], find: "nope" });
  assert.deepEqual(got[1], {}, "a find that isn't an object is left out");
});

// ---- the session -------------------------------------------------------------------

async function setup(watcher) {
  const app = fakeTarget({ name: "Chat", id: "exe:chat", pid: 801 });
  const comp = fakeComposition({ targets: [app] });
  const settings = createSettings({ file: path.join(tempDir("morse-set-"), "settings.json") });
  const events = [];
  const sessions = createSessionManager({
    comp, settings, workRoot: tempDir("morse-work-"), ...(watcher && { watcher }),
    attachments: createAttachments({ comp }), emit: (_id, e) => events.push(e), notify: () => {},
  });
  const { sessionId } = await sessions.open({ pid: 801 });
  return { s: sessions.get(sessionId), events, comp };
}

test("a preview takes the person to it at once, keeps find on the mod, and tells the agent", async () => {
  const { s, events, comp } = await setup();
  const res = await s.applyPreview([{ kind: "web", css: ".x{}" }], { request: "add a summary button", gen: s.gen, find: { say: "Top bar", selector: "#sum" } });
  assert.deepEqual(events.find((e) => e.type === "preview").mod.find, { say: "Top bar", selector: "#sum" });
  const evals = comp.adapters._log.filter(([name, op, q]) => name === "web" && op === "inspect" && q?.what === "eval");
  assert.equal(evals.length, 1, "located right after the preview");
  assert.match(evals[0][2].expression, /"#sum"/);
  assert.equal(res.find.found, false, "the fake page has no such element: the agent hears it");

  // Show me again, on a page that has it now.
  s.preview.sessions.web.inspect = async () => ({ value: { found: true, visible: true } });
  assert.deepEqual(await s.show(), { shown: "web", say: "Top bar", found: true });
});

test("Show me on an overlay part pulses it; on a kept change it asks the watcher where it runs", async () => {
  const applied = new Map();
  const watcher = { adopt: async () => true, applied: (id) => applied.get(id) || null };
  const { s, events, comp } = await setup(watcher);
  await s.applyPreview([{ kind: "ui", overlay: { anchor: "top-right", elements: [{ type: "button", label: "Sum" }] } }], { request: "add a button", gen: s.gen, find: { say: "Top right of the window" } });
  const first = events.find((e) => e.type === "locate");
  assert.ok(first, "the new button pulsed right away");
  assert.equal(first.overlayIds.length, 1);

  const kept = await s.keep();
  const modId = kept.id;
  assert.deepEqual((await comp.mods.list()).find((m) => m.id === modId).find, { say: "Top right of the window" }, "saved with the change");
  applied.set(modId, { tx: { parts: [{ adapter: "ui", handle: { id: "ov-saved" } }] }, sessions: {} });
  const before = events.length;
  assert.deepEqual(await s.show({ modId }), { shown: "overlay", say: "Top right of the window" });
  assert.deepEqual(events.slice(before).find((e) => e.type === "locate").overlayIds, ["ov-saved"]);

  // A change that isn't running, or an id that isn't a string.
  assert.deepEqual(await s.show({ modId: "mod_nope" }), { shown: null });
  await assert.rejects(s.show({ modId: 5 }), /modId must be a string/);
});
