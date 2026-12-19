// Morse changing itself, through the service over its real socket: Morse is
// always in the app list, a session can open on it, a change to it previews
// (self.state), is kept and put back by the watcher, the "Changes to Morse"
// switch takes every one off and back, and a page it added reaches only its
// own mod's Backend features. Real agent runner, mods and self adapter; the
// model, other apps and the Backend are doubles (fakes.js).
import { startTestService, collect, waitUntil } from "./helper.js";
import test from "node:test";
import assert from "node:assert/strict";
import { fakeComposition, fakeTarget, reply, say, tool } from "./fakes.js";
import { RPC } from "../../src/service/errors.js";

// The model's side: "change morse" deploys a "notes" feature and previews
// every kind of self part; "slack" tries the same from another app.
const SELF_PARTS = [
  { kind: "self", surface: "style", page: "overlay", css: "[data-morse=bar]{border-radius:24px}" },
  { kind: "self", surface: "panel", key: "notes", title: "Notes", html: "<ul id=n></ul>", js: "morse.backend('notes').get('/list')" },
  { kind: "self", surface: "command", key: "sum", label: "Summarize", request: "summarize this page" },
  { kind: "self", surface: "tray", key: "open-notes", label: "Notes", panel: "notes" },
];
function selfScript() {
  return async ({ request, step, results }) => {
    const steps = [
      // A feature the code checks pass: a route, and the handler that exports it.
      () => reply(tool("workspace_write", { path: "notes/feature.json", content: JSON.stringify({ id: "notes", title: "Notes", routes: [{ method: "GET", path: "/list", handler: "list" }] }) }),
        tool("workspace_write", { path: "notes/handler.js", content: "export function list() { return []; }\n" })),
      () => reply(tool("backend_deploy_feature", { dir: "notes" })),
      () => reply(tool("mod_preview", { parts: [...SELF_PARTS, { kind: "backend", feature: "notes" }] })),
      () => say(results.some((x) => x.error) ? `I couldn't: ${results.find((x) => x.error).text}` : "Morse has a notes page now."),
    ];
    void request;
    return (steps[step] || steps[steps.length - 1])();
  };
}

async function start(t, fakes = {}) {
  const composition = fakeComposition({ script: selfScript(), ...fakes });
  const ctx = await startTestService({ composition });
  t.after(ctx.stop);
  const states = [];
  ctx.client.on((method, params) => { if (method === "self.state") states.push(params); });
  return { ...ctx, states, surface: composition.selfSurface };
}

test("Morse is always first in the app lists, and its own processes are never listed as apps", async (t) => {
  const me = fakeTarget({ name: "node", id: "app:node", pid: process.pid });
  const s = await start(t, { targets: [fakeTarget(), me, fakeTarget({ name: "Slack", id: "app:slack", pid: 5000 })] });
  for (const method of ["targets.list", "targets.windowed"]) {
    const list = await s.client.call(method);
    assert.equal(list[0].id, "morse", method);
    assert.equal(list[0].kind, "morse");
    assert.equal(list[0].name, "Morse");
    assert.deepEqual(list.slice(1).map((a) => a.id), ["app:spotify", "app:slack"], `${method}: Morse's own process is Morse, not an app of its own`);
    assert.equal(list.filter((a) => a.pid === process.pid).length, 1);
  }
  // Even with nothing else open.
  const empty = await start(t, { targets: [] });
  assert.deepEqual((await empty.client.call("targets.list")).map((a) => a.id), ["morse"]);
});

test("the shortcut over Morse's own window opens a session on Morse itself", async (t) => {
  const s = await start(t, { frontmost: fakeTarget({ name: "node", id: "app:node", pid: process.pid }) });
  assert.equal((await s.client.call("targets.frontmost")).id, "morse");
  const opened = await s.client.call("session.open", {});
  assert.equal(opened.target.id, "morse");
  assert.equal(opened.capabilities.self.ok, true);
  assert.equal(opened.capabilities.native.ok, false);
  // Picked from the list (its pid): the same.
  const picked = await s.client.call("session.open", { pid: process.pid });
  assert.equal(picked.target.id, "morse");
});

test("change Morse: the preview reaches the shell, keep hands it to the watcher, and it stays after the session", async (t) => {
  const s = await start(t);
  const opened = await s.client.call("session.open", { pid: process.pid });
  const c = collect(s.client, opened.sessionId);
  assert.deepEqual((await s.client.call("self.state")).panels, []);
  await s.client.call("session.request", { sessionId: opened.sessionId, text: "add a notes page to morse" });
  const preview = await c.waitFor("preview");
  assert.equal(preview.mod.match.id, "morse");
  await waitUntil(() => s.states.some((st) => st.panels.length === 1), 3000, "self.state with the panel");
  const st = await s.client.call("self.state");
  assert.equal(st.on, true);
  assert.match(st.styles.overlay, /border-radius:24px/);
  assert.equal(st.styles.window, "");
  const modId = preview.mod.id;
  assert.deepEqual(st.panels.map((p) => [p.id, p.title]), [[`${modId}:notes`, "Notes"]]);
  assert.deepEqual(st.commands.map((x) => [x.label, x.request]), [["Summarize", "summarize this page"]]);
  assert.deepEqual(st.tray, [{ id: `${modId}:open-notes`, modId, label: "Notes", panel: `${modId}:notes` }]);
  await c.waitFor("done");

  // The page it added calls its own feature through the bridge.
  const r = await s.client.call("self.bridge", { panel: `${modId}:notes`, req: { op: "backend", feature: "notes", path: "/list" } });
  assert.deepEqual(r.body, { feature: "notes", path: "/list" });

  const kept = await s.client.call("session.keep", { sessionId: opened.sessionId });
  await c.waitFor("kept");
  assert.equal(kept.match.id, "morse");
  await s.client.call("session.close", { sessionId: opened.sessionId });
  await s.service.watcher.tick();
  // The watcher's copy: shown once (the preview's went with the session).
  await waitUntil(() => s.surface.state().panels.length === 1, 3000, "the kept panel");
  assert.deepEqual(s.surface.state().panels.map((p) => p.id), [`${kept.id}:notes`]);
  assert.deepEqual(s.service.watcher.appliedTo("morse"), [kept.id]);
  assert.equal((await s.client.call("self.bridge", { panel: `${kept.id}:notes`, req: { op: "backend", feature: "notes", path: "/" } })).body.feature, "notes");
});

test("the Changes to Morse switch takes every change to Morse off, and puts them back", async (t) => {
  const s = await start(t);
  await s.composition.mods.save({
    morse: 2, id: "self-mod", title: "Rounder bar", request: "", createdAt: "2026-01-01", active: true,
    match: { id: "morse", name: "Morse", kind: "morse" }, parts: [SELF_PARTS[0], SELF_PARTS[2]],
  });
  s.service.watcher.invalidate();
  await s.service.watcher.tick();
  assert.equal(s.surface.state().commands.length, 1);

  const before = s.states.length;
  await s.client.call("settings.set", { selfChanges: false });
  await waitUntil(() => s.surface.state().commands.length === 0, 3000, "taken off");
  await waitUntil(() => s.states.slice(before).some((st) => st.on === false), 3000, "self.state says off");
  assert.equal((await s.client.call("self.state")).on, false);
  // Other passes leave them off.
  await s.service.watcher.tick();
  assert.equal(s.surface.state().styles.overlay, "");

  await s.client.call("settings.set", { selfChanges: true });
  await waitUntil(() => s.surface.state().commands.length === 1, 3000, "back on");
  assert.equal((await s.client.call("self.state")).on, true);
  await assert.rejects(s.client.call("settings.set", { selfChanges: "no" }), (e) => e.code === RPC.invalidParams);
});

test("a page Morse added reaches only its own mod's features, and a gone page nothing", async (t) => {
  const s = await start(t);
  await s.composition.mods.save({
    morse: 2, id: "a", title: "A", request: "", createdAt: "2026-01-01", active: true,
    match: { id: "morse", name: "Morse", kind: "morse" }, parts: [SELF_PARTS[1]],
  });
  await s.composition.mods.save({
    morse: 2, id: "b", title: "B", request: "", createdAt: "2026-01-01", active: true,
    match: { id: "app:spotify" }, parts: [{ kind: "web", css: "x{}" }],
  });
  s.service.watcher.invalidate();
  await s.service.watcher.tick();
  await waitUntil(() => s.surface.state().panels.length === 1, 3000, "panel a");
  // Mod a has no Backend feature: nothing to call, not even one that exists.
  await assert.rejects(s.client.call("self.bridge", { panel: "a:notes", req: { op: "backend", feature: "notes", path: "/" } }), /isn't part of this page's change/);
  await assert.rejects(s.client.call("self.bridge", { panel: "a:notes", req: { op: "os.act" } }), /can't do/);
  await assert.rejects(s.client.call("self.bridge", { panel: "b:notes", req: { op: "backend", feature: "notes" } }), (e) => e.code === RPC.invalidParams);
  await assert.rejects(s.client.call("self.bridge", { req: {} }), (e) => e.code === RPC.invalidParams);
});

test("a change to Morse can't be made from another app's session", async (t) => {
  const s = await start(t);
  const opened = await s.client.call("session.open", {});
  assert.equal(opened.target.id, "app:spotify");
  const c = collect(s.client, opened.sessionId);
  await s.client.call("session.request", { sessionId: opened.sessionId, text: "add a notes page to morse" });
  const done = await c.waitFor("done");
  assert.match(done.summary, /couldn't/i);
  assert.equal(c.byType("preview").length, 0);
  assert.equal(s.surface.size, 0);
});
