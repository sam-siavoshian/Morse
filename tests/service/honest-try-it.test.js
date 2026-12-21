// What the bar says about a change is what is true of it. Each case was seen
// for real while filming Morse in Spotify, Claude and Cursor (2026-12-20):
//   - "Try it" while Morse was still changing the feature
//   - "Try it" about a button drawn over a window Morse never found
//   - a feature that vanished the moment it was kept
//   - a saved feature turned off because the app had dropped the connection
//   - Undo during a run, and the run went on to put the change back
//   - an app closed and reopened again and again for a way in it doesn't have
import { startTestService, collect, waitUntil } from "./helper.js";
import { tempDir } from "../helpers/home.js";
import test from "node:test";
import assert from "node:assert/strict";
import { createWatcher } from "../../src/service/watcher.js";
import { createAttachments } from "../../src/service/attach.js";
import { fakeComposition, fakeTarget, reply, say, tool } from "./fakes.js";
import { createToolHandlers } from "../../src/agent/bridge.js";

async function openSession(t, opts) {
  const ctx = await startTestService(opts);
  t.after(ctx.stop);
  const opened = await ctx.client.call("session.open", { reuse: true });
  const c = collect(ctx.client, opened.sessionId);
  const state = async () => (await ctx.client.call("session.list")).find((x) => x.id === opened.sessionId)?.state;
  return { ...ctx, ...opened, c, state, page: () => ctx.composition.adapters._page(opened.target.id) };
}
const previews = (...parts) => async ({ step }) => (step === 0 ? reply(tool("mod_preview", { parts })) : say("It is live."));
const OVERLAY = { kind: "ui", overlay: { anchor: "top-right", elements: [{ type: "timer", id: "tea", mode: "countdown", seconds: 300 }] } };

test("a change on the app is ready to try only when Morse is done with it", async (t) => {
  let open; const gate = new Promise((r) => (open = r));
  const s = await openSession(t, { fakes: { gate } });
  await s.client.call("session.request", { sessionId: s.sessionId, text: "hide the sidebar slow" });
  await s.c.waitFor("preview");
  assert.equal(await s.state(), "working", "on the app, and Morse still works on it");
  open();
  const done = await s.c.waitFor("done");
  assert.ok(done.mod);
  assert.equal(done.unseen, undefined);
  assert.equal(await s.state(), "preview");
});

test("a button drawn over a window Morse never found: the model and the person are told, and told again once it shows", async (t) => {
  let hidden = true;
  const s = await openSession(t, { fakes: { noWindow: () => hidden, script: previews(OVERLAY) } });
  await s.client.call("session.request", { sessionId: s.sessionId, text: "pin a timer" });
  const done = await s.c.waitFor("done");
  assert.equal(done.unseen, "window");
  const result = s.composition.agent.sdk.calls.flatMap((c) => c.results).find((r) => /applied/.test(r.text));
  assert.match(result.text, /Not on screen: Morse can't find a window of this app/);
  assert.doesNotMatch(result.text, /Look at it with screenshot/);
  // Drawn again from its view (the bar opened again), it says the same.
  const view = async () => (await s.client.call("session.open", { reuse: true })).view.events.find((e) => e.type === "done");
  assert.equal((await view()).unseen, "window");

  s.composition.adapters._redraw();
  assert.equal(s.c.byType("onscreen").length, 0, "still no window");
  hidden = false;
  s.composition.adapters._redraw();
  await s.c.waitFor("onscreen");
  assert.equal((await view()).unseen, undefined);
  // Put out of sight later (minimised), it was still there to try.
  hidden = true;
  s.composition.adapters._redraw();
  s.composition.adapters._redraw();
  assert.equal(s.c.byType("onscreen").length, 1);
});

test("undone before its window ever showed: nothing says it is on screen now", async (t) => {
  const s = await openSession(t, { fakes: { noWindow: () => true, script: previews(OVERLAY) } });
  await s.client.call("session.request", { sessionId: s.sessionId, text: "pin a timer" });
  await s.c.waitFor("done");
  await s.client.call("session.undo", { sessionId: s.sessionId });
  await s.c.waitFor("reverted");
  assert.equal(s.c.byType("onscreen").length, 0);
});

test("a change in the page itself, or drawn over a window that is there, is ready as before", async (t) => {
  const page = await openSession(t, { fakes: { noWindow: () => true, script: previews({ kind: "web", css: "a{}" }, OVERLAY) } });
  await page.client.call("session.request", { sessionId: page.sessionId, text: "both" });
  assert.equal((await page.c.waitFor("done")).unseen, undefined, "part of it is in the page");
  const drawn = await openSession(t, { fakes: { script: previews(OVERLAY) } });
  await drawn.client.call("session.request", { sessionId: drawn.sessionId, text: "a timer" });
  assert.equal((await drawn.c.waitFor("done")).unseen, undefined);
});

test("the app closed by the time Morse is done: not \"Try it\"", async (t) => {
  const comp = fakeComposition({ script: previews({ kind: "web", css: "a{}" }) });
  let alive = true;
  comp.targets.alive = () => alive;
  const apply = comp.mods.apply;
  comp.mods.apply = async (...a) => { const tx = await apply(...a); setTimeout(() => { alive = false; }, 0); return tx; };
  const s = await openSession(t, { composition: comp });
  await s.client.call("session.request", { sessionId: s.sessionId, text: "a change" });
  assert.equal((await s.c.waitFor("done")).unseen, "closed");
});

test("mod_preview's words for an overlay: how to look at it, or that it isn't on screen", async () => {
  const run = (unseen) => createToolHandlers({ workspace: tempDir("morse-ws-"), sessions: {}, mods: { preview: async () => ({ handle: "p", applied: true, ...(unseen && { unseen }) }) } }).mod_preview({ parts: [OVERLAY] });
  assert.match((await run()).ui, /Look at it with screenshot/);
  assert.match((await run("window")).ui, /Not on screen/);
});

test("a kept feature that adds its button only once is still there after Keep", async (t) => {
  const s = await openSession(t, { fakes: { script: previews({ kind: "web", js: "once:albums" }) } });
  await s.client.call("session.request", { sessionId: s.sessionId, text: "an albums button" });
  await s.c.waitFor("done");
  assert.deepEqual(s.page(), ["once:albums"]);
  const saved = await s.client.call("session.keep", { sessionId: s.sessionId });
  assert.deepEqual(s.page(), ["once:albums"], "kept, and still on the page");
  assert.deepEqual(s.service.watcher.appliedTo(s.target.id), [saved.id]);
  await s.client.call("mods.toggle", { id: saved.id, active: false });
  await waitUntil(() => s.page().length === 0, 2000, "and it is the saved one: off takes it off");
});

test("keep while the watcher can't put the saved copy on: the change stays as it is", async (t) => {
  const comp = fakeComposition({ script: previews({ kind: "web", js: "once:albums" }) });
  const s = await openSession(t, { composition: comp });
  await s.client.call("session.request", { sessionId: s.sessionId, text: "an albums button" });
  await s.c.waitFor("done");
  const apply = comp.mods.apply;
  let n = 0;
  comp.mods.apply = (...a) => (n++ === 0 ? Promise.reject(new Error("no")) : apply(...a));
  await s.client.call("session.keep", { sessionId: s.sessionId });
  assert.deepEqual(s.page(), ["once:albums"], "put back for this session");
  await s.client.call("session.close", { sessionId: s.sessionId });
  assert.deepEqual(s.page(), []);
});

const saved = (over = {}) => ({ morse: 2, id: "kept1", title: "Kept", request: "", createdAt: "2026-01-01", active: true, match: { id: "app:spotify" }, parts: [{ kind: "web", css: ".k{}" }], ...over });

test("watcher: the app dropped the connection: the saved feature goes on again through a new one, and isn't turned off", async (t) => {
  const comp = fakeComposition();
  await comp.mods.save(saved());
  const watcher = createWatcher({ comp, attachments: createAttachments({ comp }), crashWindowMs: 40 });
  t.after(() => watcher.stop());
  await watcher.tick();
  assert.equal(comp.adapters._page("app:spotify").length, 1);
  await new Promise((r) => setTimeout(r, 80)); // it had been on for a while
  await comp.adapters._drop("web");
  assert.equal(comp.adapters._page("app:spotify").length, 0);
  await watcher.tick();
  assert.equal(comp.adapters._page("app:spotify").length, 1, "back through a new connection");
  assert.equal((await comp.mods.get("kept1")).active, true);
  assert.deepEqual(watcher.appliedTo("app:spotify"), ["kept1"]);
});

test("watcher: the connection gone while a feature goes on: tried again later through a new one, not turned off for it", async (t) => {
  const comp = fakeComposition();
  await comp.mods.save(saved());
  const apply = comp.mods.apply;
  let n = 0;
  comp.mods.apply = async (...a) => { if (n++ === 0) await comp.adapters._drop("web"); return apply(...a); };
  const watcher = createWatcher({ comp, attachments: createAttachments({ comp }), retryMs: 60 });
  t.after(() => watcher.stop());
  await watcher.tick();
  assert.equal(comp.adapters._page("app:spotify").length, 0);
  assert.equal((await comp.mods.get("kept1")).active, true);
  await watcher.tick();
  assert.equal(n, 1, "not at once: it may be what broke the connection");
  await new Promise((r) => setTimeout(r, 80));
  await watcher.tick();
  assert.equal(comp.adapters._page("app:spotify").length, 1);
});

test("watcher: a feature that takes the connection down every time is turned off after three", async (t) => {
  const comp = fakeComposition();
  await comp.mods.save(saved());
  const apply = comp.mods.apply;
  let n = 0;
  comp.mods.apply = async (...a) => { n++; const tx = await apply(...a); await comp.adapters._drop("web"); return tx; };
  const off = [];
  const watcher = createWatcher({ comp, attachments: createAttachments({ comp }), retryMs: 20, emit: (e) => { if (e.type === "mod.disabled") off.push(e); } });
  t.after(() => watcher.stop());
  for (let i = 0; i < 12 && !off.length; i++) { await watcher.tick(); await new Promise((r) => setTimeout(r, 25)); }
  assert.equal(n, 3);
  assert.equal((await comp.mods.get("kept1")).active, false);
  assert.match(off[0].reason, /dropped its connection/);
});

test("watcher: an app that dies while a feature goes on counts as a crash of it", async (t) => {
  const targets = [fakeTarget()];
  const comp = fakeComposition({ targets });
  await comp.mods.save(saved());
  comp.mods.apply = async () => { await comp.adapters._drop("web"); throw new Error("the web adapter is detached"); };
  const watcher = createWatcher({ comp, attachments: createAttachments({ comp }) });
  t.after(() => watcher.stop());
  for (const crashes of [1, 2]) {
    await watcher.tick();
    targets.length = 0;
    await watcher.tick();
    assert.equal((await comp.mods.get("kept1"))._state.crashes, crashes);
    targets.push(fakeTarget());
  }
  assert.equal(comp.mods.isSafeToApply(await comp.mods.get("kept1")), false, "two of them turn it off");
});

test("watcher: an app that closes its connection and then dies still counts as a crash of what was just put on", async (t) => {
  const targets = [fakeTarget()];
  const comp = fakeComposition({ targets });
  await comp.mods.save(saved());
  const { service, stop } = await startTestService({ composition: comp, watchInterval: 30 });
  t.after(stop);
  await waitUntil(() => comp.adapters._page("app:spotify").length === 1, 2000, "applied");
  await comp.adapters._drop("web");
  await waitUntil(() => service.watcher.appliedTo("app:spotify").length === 0, 2000, "seen as lost");
  targets.length = 0;
  await waitUntil(async () => (await comp.mods.get("kept1"))._state?.crashes === 1, 2000, "counted");
});

test("Undo while Morse still works stops that work", async (t) => {
  let open; const gate = new Promise((r) => (open = r));
  // Shows a change, then, once the gate opens, a better one. Asked again: the header.
  const css = (c) => reply(tool("mod_preview", { parts: [{ kind: "web", css: c }] }));
  const script = async ({ request, step }) => {
    if (/dim the header/.test(request)) return step === 0 ? css("header{opacity:.5}") : say("Dimmed.");
    if (step === 0) return css("first{}");
    if (step === 1) { await gate; return css("late{}"); }
    return say("Hidden.");
  };
  const s = await openSession(t, { fakes: { script } });
  await s.client.call("session.request", { sessionId: s.sessionId, text: "hide the sidebar" });
  await s.c.waitFor("preview");
  await s.client.call("session.undo", { sessionId: s.sessionId });
  await s.c.waitFor("reverted");
  assert.deepEqual(s.page(), []);
  open();
  await new Promise((r) => setTimeout(r, 150));
  assert.deepEqual(s.page(), [], "nothing is put back");
  assert.equal(s.c.byType("done").length, 0);
  assert.equal(await s.state(), "idle");
  // And the next request is taken, not "still working on the last request".
  const mark = s.c.mark();
  await s.client.call("session.request", { sessionId: s.sessionId, text: "dim the header" });
  await s.c.waitFor("done", { from: mark });
  assert.deepEqual(s.page(), ["header{opacity:.5}"]);
});

test("an app that can't be reached after a reopen is reopened once per request, not for every step", async (t) => {
  const comp = fakeComposition({ script: async ({ step }) => (step < 3 ? reply(tool("web_inspect", { selector: "body" })) : say("I couldn't reach it.")) });
  let reopened = 0;
  const web = comp.adapters.get("web");
  web.probe = async (target) => ({ ok: false, needsRelaunch: true, reason: "no way in", relaunch: { exe: target.exe, args: [] } });
  comp.targets.relaunch = async () => { reopened++; throw new Error("Spotify didn't start with a debugging port"); };
  const s = await openSession(t, { composition: comp });
  await s.client.call("session.request", { sessionId: s.sessionId, text: "a change" });
  await s.c.waitFor("done");
  assert.equal(reopened, 1);
  const told = comp.agent.sdk.calls.flatMap((c) => c.results).filter((r) => /didn't start with a debugging port/.test(r.text));
  assert.equal(told.length, 3, "each step hears why");
  const mark = s.c.mark();
  await s.client.call("session.request", { sessionId: s.sessionId, text: "try again" });
  await s.c.waitFor("done", { from: mark });
  assert.equal(reopened, 2, "a new request may try once more");
});

test("a web feature kept while the app was still open from Morse's own reopen comes back after a restart too, on autopilot only", async (t) => {
  const keep = async (s) => {
    await s.client.call("session.request", { sessionId: s.sessionId, text: "hide the sidebar" });
    await s.c.waitFor("done");
    return s.client.call("session.keep", { sessionId: s.sessionId });
  };
  // Reachable without Morse's doing: never reopened for it.
  assert.equal((await keep(await openSession(t))).reopen, undefined);

  for (const autonomy of ["auto", "ask"]) {
    // Reopened for a request that was undone; the next session finds it reachable.
    const first = await openSession(t, { autonomy, fakes: { webNeedsRelaunch: true } });
    await first.client.call("session.request", { sessionId: first.sessionId, text: "hide the sidebar" });
    if (autonomy === "ask") {
      const p = await first.c.waitFor("permission");
      await first.client.call("session.answer", { sessionId: first.sessionId, id: p.id, grant: true });
    }
    await first.c.waitFor("done");
    await first.client.call("session.undo", { sessionId: first.sessionId });
    await first.client.call("session.close", { sessionId: first.sessionId });
    const { sessionId } = await first.client.call("session.open", { reuse: true });
    const kept = await keep({ ...first, sessionId, c: collect(first.client, sessionId) });
    assert.equal(kept.reopen, autonomy === "auto" ? true : undefined, `${autonomy}: that OK was for the change that was undone`);
    assert.equal(first.composition.targets._calls.relaunch.length, 1, "no second reopen for it");
  }
});
