// "Show me": after a preview Morse takes the person to what was added, and the
// overlay's Show me button does it again (src/service/find.js). People used to
// get a feature and not know where it was.
import { tempDir } from "../helpers/home.js";
import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import path from "node:path";
import { locateSource, showMod, overlayIdsOf, RING_MS } from "../../src/service/find.js";
import { createMod, validateMod, normalizeFind, FIND_SAY_MAX } from "../../src/mods/schema.js";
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
  assert.equal(asked[0].what, "eval");
  assert.match(asked[0].expression, /"#sum"/);

  // Not found: said, so the agent fixes the selector.
  const miss = { inspect: async () => ({ value: { found: false, error: "not a valid CSS selector" } }) };
  assert.deepEqual(await showMod({ mod, sessions: { web: miss } }), { shown: null, say: "Top right", found: false, error: "not a valid CSS selector" });

  // A page that never answers doesn't hold the run.
  const stuck = { inspect: () => new Promise(() => {}) };
  const t0 = Date.now();
  assert.equal((await showMod({ mod, sessions: { web: stuck }, timeoutMs: 50 })).found, false);
  assert.ok(Date.now() - t0 < 1000);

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
});

// ---- the agent's tool --------------------------------------------------------------

test("mod_preview takes find and passes it on; the tool says what it's for", async () => {
  const def = TOOL_DEFS.find((t) => t.name === "mod_preview");
  assert.deepEqual(Object.keys(def.inputSchema.properties.find.properties), ["say", "selector"]);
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
