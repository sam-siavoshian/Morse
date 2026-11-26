import test from "node:test";
import assert from "node:assert/strict";
import { startTestService, collect } from "./helper.js";
import { connectBridge } from "../../src/service/bridge.js";
import { fakeComposition, makeModStore } from "./fakes.js";

test("status over the socket", async () => {
  const { client, stop } = await startTestService();
  const s = await client.call("status");
  assert.equal(s.version, "2.0.0");
  assert.ok(s.hotkey);
  assert.equal(typeof s.memoryMb, "number");
  await stop();
});

test("targets.frontmost / list", async () => {
  const { client, stop } = await startTestService();
  const front = await client.call("targets.frontmost");
  assert.equal(front.name, "Spotify");
  const list = await client.call("targets.list");
  assert.ok(list.length >= 2);
  await stop();
});

test("session.open returns target + capabilities without blocking on the dossier", async () => {
  const { client, stop } = await startTestService();
  const t0 = Date.now();
  const { sessionId, target, capabilities } = await client.call("session.open", {});
  assert.ok(sessionId);
  assert.equal(target.name, "Spotify");
  assert.ok(capabilities.web.ok);
  assert.ok(Date.now() - t0 < 1000); // open is prompt; the dossier builds behind it
  await stop();
});

test("full request flow: progress, preview, keep (saves a mod)", async () => {
  const { client, stop } = await startTestService();
  await client.call("subscribe");
  const { sessionId } = await client.call("session.open", {});
  const c = collect(client, sessionId);
  await client.call("session.request", { sessionId, text: "hide the sidebar" });
  const preview = await c.waitFor("preview");
  assert.equal(preview.mod.title, "Hide the sidebar");
  assert.ok(c.byType("progress").length >= 1);
  assert.ok(c.byType("tool").length >= 1);
  // Keep -> persisted as a mod.
  const saved = await client.call("session.keep", { sessionId });
  assert.ok(saved.id);
  const mods = await client.call("mods.list");
  assert.equal(mods.length, 1);
  assert.equal(mods[0].title, "Hide the sidebar");
  await stop();
});

test("request flow: undo reverts the live preview and saves nothing", async () => {
  const fakes = {};
  const { client, composition, stop } = await startTestService({ fakes });
  await client.call("subscribe");
  const { sessionId } = await client.call("session.open", {});
  const c = collect(client, sessionId);
  await client.call("session.request", { sessionId, text: "hide the sidebar" });
  await c.waitFor("preview");
  await client.call("session.undo", { sessionId });
  await c.waitFor("reverted");
  assert.equal((await client.call("mods.list")).length, 0);
  // The adapter saw an apply then a revert.
  const ev = composition.adapters._events.map((e) => e[1]);
  assert.ok(ev.includes("apply") && ev.includes("revert"));
  await stop();
});

test("request flow: the agent asks, the overlay answers", async () => {
  const { client, stop } = await startTestService();
  await client.call("subscribe");
  const { sessionId } = await client.call("session.open", {});
  const c = collect(client, sessionId);
  const run = client.call("session.request", { sessionId, text: "ask and hide the sidebar" });
  const q = await c.waitFor("question");
  assert.match(q.question, /sidebar/);
  assert.deepEqual(q.choices, ["Left", "Right"]);
  await client.call("session.answer", { sessionId, id: q.id, answer: "Left" });
  await c.waitFor("preview");
  await run;
  assert.ok(c.byType("progress").some((e) => /Left/.test(e.line)));
  await stop();
});

test("permission prompt flows through as an event and is answered", async () => {
  const { client, stop } = await startTestService({ fakes: { webNeedsRelaunch: true } });
  await client.call("subscribe");
  const { sessionId } = await client.call("session.open", {});
  const c = collect(client, sessionId);
  const run = client.call("session.request", { sessionId, text: "hide the sidebar" });
  const perm = await c.waitFor("permission");
  assert.equal(perm.permission.kind, "relaunch");
  await client.call("session.answer", { sessionId, id: perm.id, grant: true });
  await c.waitFor("preview");
  await run;
  await stop();
});

test("a denied permission surfaces an error, not a fake success", async () => {
  const { client, stop } = await startTestService({ fakes: { webNeedsRelaunch: true } });
  await client.call("subscribe");
  const { sessionId } = await client.call("session.open", {});
  const c = collect(client, sessionId);
  const run = client.call("session.request", { sessionId, text: "hide the sidebar" });
  const perm = await c.waitFor("permission");
  await client.call("session.answer", { sessionId, id: perm.id, grant: false });
  await c.waitFor("error");
  await run;
  assert.equal((await client.call("mods.list")).length, 0);
  await stop();
});

test("a request that can't be done ends in an honest error", async () => {
  const { client, stop } = await startTestService();
  await client.call("subscribe");
  const { sessionId } = await client.call("session.open", {});
  const c = collect(client, sessionId);
  await client.call("session.request", { sessionId, text: "fail to find it" });
  const err = await c.waitFor("error");
  assert.match(err.message, /Couldn't find/);
  assert.ok(err.hint);
  await stop();
});

test("cancel aborts the run and reverts an unsaved preview", async () => {
  const { client, stop } = await startTestService();
  await client.call("subscribe");
  const { sessionId } = await client.call("session.open", {});
  const c = collect(client, sessionId);
  await client.call("session.request", { sessionId, text: "hide the sidebar" });
  await c.waitFor("preview");
  await client.call("session.cancel", { sessionId });
  await c.waitFor("cancelled");
  assert.equal((await client.call("mods.list")).length, 0);
  await stop();
});

test("follow-up request in the same session", async () => {
  const { client, stop } = await startTestService();
  await client.call("subscribe");
  const { sessionId } = await client.call("session.open", {});
  const c = collect(client, sessionId);
  await client.call("session.request", { sessionId, text: "hide the sidebar" });
  await c.waitFor("preview");
  await client.call("session.undo", { sessionId });
  await client.call("session.request", { sessionId, text: "hide the sidebar again" });
  await c.waitFor("preview");
  const info = (await client.call("session.list")).find((s) => s.id === sessionId);
  assert.equal(info.requests, 2);
  await stop();
});

test("backend part deploys a feature through the backend manager", async () => {
  const { client, stop } = await startTestService();
  await client.call("subscribe");
  const { sessionId } = await client.call("session.open", {});
  const c = collect(client, sessionId);
  await client.call("session.request", { sessionId, text: "backend csv export" });
  const preview = await c.waitFor("preview");
  assert.ok(preview.mod.parts.some((p) => p.kind === "backend"));
  const status = await client.call("backend.status");
  assert.ok(status.features.includes("csv-export"));
  await stop();
});

test("mods: save, toggle, export, import, remove, with notifications", async () => {
  const { client, stop } = await startTestService();
  await client.call("subscribe");
  const changes = [];
  client.on((m, p) => { if (m === "mods.changed") changes.push(p); });
  const mod = { morse: 2, title: "Test", request: "t", match: { id: "app:spotify", name: "Spotify" }, parts: [{ kind: "web", css: "a{}" }] };
  const saved = await client.call("mods.save", { mod });
  assert.ok(saved.id);
  await client.call("mods.toggle", { id: saved.id, active: false });
  const out = await client.call("mods.export", { id: saved.id });
  assert.ok(out.json);
  const imported = await client.call("mods.import", { payload: { ...mod, id: "mod_other", title: "Other" } });
  assert.equal(imported.title, "Other");
  await client.call("mods.remove", { id: saved.id });
  assert.ok(changes.length >= 4);
  await stop();
});

test("settings.get / settings.set over the socket, with a change notification", async () => {
  const { client, stop } = await startTestService();
  await client.call("subscribe");
  const changes = [];
  client.on((m, p) => { if (m === "settings.changed") changes.push(p); });
  const next = await client.call("settings.set", { agent: "codex", model: "o4" });
  assert.equal(next.agent, "codex");
  const got = await client.call("settings.get");
  assert.equal(got.agent, "codex");
  assert.ok(changes.length >= 1);
  await stop();
});

test("doctor over the socket", async () => {
  const { client, stop } = await startTestService();
  const d = await client.call("doctor");
  assert.ok(d.rows.find((r) => r.label === "agent"));
  assert.ok(d.rows.find((r) => r.label === "rea"));
  await stop();
});

test("the bridge serves the agent's morse tools to a session's capabilities", async () => {
  // Prove the real round-trip: register a session's handler table under a token
  // and call a tool over the bridge socket, exactly as the morse MCP server does.
  const { service, stop } = await startTestService();
  const captured = {};
  const caps = {
    target: { id: "app:x", name: "X" },
    dossier: async () => ({ summary: "hi" }),
    adapter: async () => ({ inspect: async () => ({ ok: true }) }),
    backend: { deployFeature: async () => ({ id: "f" }), call: async () => ({}), logs: async () => [] },
    mods: { preview: async (m) => { captured.preview = m; return { ok: true }; }, revert: async () => {}, save: async () => ({ id: "m" }) },
    screenshot: async () => ({ png: Buffer.from("p") }),
    report: (l) => { captured.report = l; },
    ask: async () => "ans",
  };
  const handlers = service.comp.agent.createToolHandlers(caps);
  const unregister = service.bridge.register("token123", handlers);
  const conn = connectBridge({ socketPath: service.bridge.socketPath, token: "token123" });
  assert.deepEqual(await conn.hello(), { ok: true });
  const info = await conn.call("target_info", {});
  assert.equal(info.name, "X");
  await conn.call("report", { line: "working" });
  assert.equal(captured.report, "working");
  await conn.call("mod_preview", { mod: { id: "mm" } });
  assert.equal(captured.preview.id, "mm");
  // A wrong token can't reach the handlers.
  const bad = connectBridge({ socketPath: service.bridge.socketPath, token: "nope" });
  assert.deepEqual(await bad.hello(), { ok: false });
  await assert.rejects(() => bad.call("target_info", {}));
  conn.close(); bad.close(); unregister();
  await stop();
});

test("process watcher re-applies saved mods when an app appears, cleans up when it goes", async () => {
  const store = makeModStore({ initial: [{
    morse: 2, id: "mod_watch", title: "Hide ads", active: true,
    match: { id: "app:spotify", name: "Spotify" }, parts: [{ kind: "web", css: ".ad{display:none}" }],
  }] });
  const targets = [require_target("Spotify", "app:spotify", 4242)];
  const comp = fakeComposition({ mods: store, targets });
  const { service, composition, stop } = await startTestService({ composition: comp, watchInterval: 30 });
  // The watcher ran on start; wait a beat and confirm the mod was applied.
  await waitUntil(() => service.watcher.tracked === 1, 2000);
  assert.ok(composition.adapters._events.some((e) => e[1] === "apply"));
  // App exits -> cleanup reverts + detaches.
  targets.length = 0;
  await waitUntil(() => service.watcher.tracked === 0, 2000);
  assert.ok(composition.adapters._events.some((e) => e[1] === "revert"));
  await stop();
});

function require_target(name, id, pid) {
  return { id, name, pid, pids: [pid], exe: `/A/${name}`, kind: "electron",
    capabilities: { web: { ok: true }, native: { ok: true }, ui: { ok: true } } };
}
async function waitUntil(fn, timeout = 2000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) { if (await fn()) return; await new Promise((r) => setTimeout(r, 20)); }
  throw new Error("waitUntil timed out");
}

test("clean shutdown detaches adapters and reverts previews", async () => {
  const { client, service, composition, stop } = await startTestService();
  await client.call("subscribe");
  const { sessionId } = await client.call("session.open", {});
  const c = collect(client, sessionId);
  await client.call("session.request", { sessionId, text: "hide the sidebar" });
  await c.waitFor("preview");
  await service.stop(); // shutdown with an unsaved preview live
  assert.ok(composition.adapters._events.some((e) => e[1] === "revert"));
  assert.ok(composition.adapters._events.some((e) => e[1] === "detach"));
  await stop();
});
