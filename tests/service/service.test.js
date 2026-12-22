// The service over its real socket, with the REAL agent runner, tool handlers
// and mods code (only the model, the adapters' targets and the backend are
// doubles; see fakes.js). Each test asserts on what is applied to the app
// right now (`page`), not just on the events.
import { startTestService, collect, waitUntil } from "./helper.js";
import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { promises as fs } from "node:fs";
import path from "node:path";
import { fakeComposition, fakeTarget } from "./fakes.js";
import { RPC } from "../../src/service/errors.js";
import { paths } from "../../src/shared/paths.js";
import { connectAuthed } from "../../src/service/transport.js";
import { VERSION } from "../../src/service/version.js";

// The tests of the person's cards and questions turn autopilot off.
const ASK = { autonomy: "ask" };

async function openSession(t, opts) {
  const ctx = await startTestService(opts);
  t.after(ctx.stop);
  const opened = await ctx.client.call("session.open", {});
  const c = collect(ctx.client, opened.sessionId);
  const page = () => ctx.composition.adapters._page(opened.target.id);
  return { ...ctx, ...opened, c, page };
}

test("status over the socket", async (t) => {
  const { client, stop } = await startTestService();
  t.after(stop);
  const s = await client.call("status");
  assert.equal(s.version, VERSION);
  assert.ok(s.hotkey);
  assert.equal(s.sessions, 0);
});

test("bad input gets the JSON-RPC error it deserves, and the daemon keeps going", async (t) => {
  const { client, sock, stop } = await startTestService();
  t.after(stop);
  await assert.rejects(client.call("nope"), (e) => e.code === RPC.methodNotFound);
  // Inherited object properties are not methods.
  for (const m of ["constructor", "toString", "__proto__", "hasOwnProperty"]) await assert.rejects(client.call(m), (e) => e.code === RPC.methodNotFound, m);
  await assert.rejects(client.call("session.request", { text: "x" }), (e) => e.code === RPC.invalidParams);
  await assert.rejects(client.call("session.request", { sessionId: "missing", text: "x" }), (e) => e.code === RPC.noSession);
  await assert.rejects(client.call("session.open", { pid: "12; rm -rf /" }), (e) => e.code === RPC.invalidParams);
  await assert.rejects(client.call("mods.toggle", { id: "x", active: "yes" }), (e) => e.code === RPC.invalidParams);
  await assert.rejects(client.call("settings.set", { hotkey: "Space" }), (e) => e.code === RPC.invalidParams && /hotkey/.test(e.message));
  await assert.rejects(client.call("settings.set", { notAKey: 1 }), (e) => e.code === RPC.invalidParams);

  // Raw lines: a parse error and a non-object params each get an error reply.
  const raw = await connectAuthed(sock); // a named pipe on Windows; past the key handshake
  let got = "";
  raw.on("data", (d) => (got += d));
  raw.on("error", () => {}); // the oversized write below is cut off mid-way
  raw.write("{not json\n");
  raw.write(JSON.stringify({ jsonrpc: "2.0", id: 7, method: "status", params: 3 }) + "\n");
  raw.write(JSON.stringify([{ jsonrpc: "2.0", id: 8, method: "status" }]) + "\n");
  await waitUntil(() => got.split("\n").filter(Boolean).length >= 3, 2000, "three replies");
  const replies = got.split("\n").filter(Boolean).map((l) => JSON.parse(l));
  assert.equal(replies[0].error.code, RPC.parse);
  assert.equal(replies[1].id, 7); assert.equal(replies[1].error.code, RPC.invalidParams);
  assert.equal(replies[2].error.code, RPC.invalidRequest);
  // A line over the limit drops that connection only.
  const closed = new Promise((r) => raw.once("close", r));
  raw.write("x".repeat(9 * 1024 * 1024));
  await closed;
  assert.equal((await client.call("status")).version, VERSION);
});

test("session.open: the frontmost app, its capabilities and its mods; a miss says why", async (t) => {
  const { client, stop } = await startTestService();
  t.after(stop);
  const t0 = Date.now();
  const opened = await client.call("session.open", {});
  assert.ok(Date.now() - t0 < 1000, "opening never waits on the dossier");
  assert.equal(opened.target.name, "Spotify");
  assert.ok(opened.capabilities.web.ok);
  assert.deepEqual(opened.mods, []);
  const byPid = await client.call("session.open", { pid: 5000 });
  assert.equal(byPid.target.name, "Slack");

  const none = await startTestService({ fakes: { frontmost: null } });
  t.after(none.stop);
  await assert.rejects(none.client.call("session.open", {}), (e) => /frontmost/.test(e.message) && /xdotool/.test(e.data?.hint));
});

test("request → plain progress → live preview → done with the mod → keep: the watcher owns it after the session closes", async (t) => {
  const s = await openSession(t);
  await s.client.call("session.request", { sessionId: s.sessionId, text: "hide the sidebar" });
  const preview = await s.c.waitFor("preview");
  assert.equal(preview.mod.title, "Hide the sidebar");
  assert.deepEqual(s.page(), [".sidebar{display:none}"], "the change is on the page");
  const done = await s.c.waitFor("done");
  assert.equal(done.mod.id, preview.mod.id, "done carries the live preview so Keep stays on screen");
  assert.equal(done.summary, "It's live now.");

  // Progress is plain words: the agent's report line and labelled tools, never raw tool names or token deltas.
  assert.ok(s.c.byType("progress").some((e) => e.line === "Found the sidebar"));
  // Morse's own steps reach the overlay, checked: no control characters, no blank steps, no tool line for the plan itself.
  assert.deepEqual(s.c.byType("plan")[0].steps, [{ title: "Find the sidebar", state: "now" }, { title: "Hide it", state: "next" }]);
  assert.ok(!s.c.byType("tool").some((e) => /plan|Working/.test(e.label)), `the plan isn't shown as a tool line: ${s.c.byType("tool").map((e) => `${e.name}=${e.label}`).join(", ")}`);
  const tools = s.c.byType("tool");
  assert.ok(tools.length >= 2 && tools.every((e) => e.label && !/[_]|mcp/.test(e.label)), tools.map((e) => e.label).join("|"));
  assert.ok(!s.c.events.some((e) => /mcp__/.test(JSON.stringify(e))));
  // The agent's web_inspect query reached the web adapter as it was asked.
  assert.ok(s.composition.adapters._log.some(([n, op, q]) => n === "web" && op === "inspect" && q.selector === ".sidebar"));

  const saved = await s.client.call("session.keep", { sessionId: s.sessionId });
  await s.c.waitFor("kept");
  assert.equal(saved.active, true);
  assert.equal((await s.client.call("mods.list"))[0].id, saved.id);
  assert.deepEqual(s.page(), [".sidebar{display:none}"], "applied exactly once: the watcher's copy replaced the preview");
  assert.deepEqual(s.service.watcher.appliedTo(s.target.id), [saved.id]);

  await s.client.call("session.close", { sessionId: s.sessionId });
  assert.deepEqual(s.page(), [".sidebar{display:none}"], "a kept mod outlives its session");
  assert.equal(s.service.sessions.count(), 0);

  // Turning it off takes it off the app now; on puts it back; remove takes it away.
  await s.client.call("mods.toggle", { id: saved.id, active: false });
  await waitUntil(() => s.page().length === 0, 2000, "toggle off reverts");
  await s.client.call("mods.toggle", { id: saved.id, active: true });
  await waitUntil(() => s.page().length === 1, 2000, "toggle on reapplies");
  await s.client.call("mods.remove", { id: saved.id });
  await waitUntil(() => s.page().length === 0, 2000, "remove reverts");
});

test("undo reverts the preview and saves nothing; a follow-up goes to the same agent with that context", async (t) => {
  const s = await openSession(t);
  await s.client.call("session.request", { sessionId: s.sessionId, text: "hide the sidebar" });
  await s.c.waitFor("done");
  await s.client.call("session.undo", { sessionId: s.sessionId });
  await s.c.waitFor("reverted");
  assert.deepEqual(s.page(), []);
  assert.equal((await s.client.call("mods.list")).length, 0);

  const mark = s.c.mark();
  await s.client.call("session.request", { sessionId: s.sessionId, text: "dim the header instead" });
  await s.c.waitFor("done", { from: mark });
  assert.equal(s.composition.agent.runs.length, 2, "one run per request");
  const followUp = s.composition.agent.sdk.calls.find((c) => /dim the header/.test(c.request));
  assert.match(followUp.request, /undid your change "Hide the sidebar"/);
  assert.ok(JSON.stringify(followUp.messages).includes("hide the sidebar"), "the follow-up run carries the earlier conversation");
  assert.deepEqual(s.page(), ["header{opacity:.5}"]);
});

test("a second preview replaces the first instead of stacking on it", async (t) => {
  const s = await openSession(t);
  await s.client.call("session.request", { sessionId: s.sessionId, text: "hide the sidebar, try twice" });
  await s.c.waitFor("done");
  assert.equal(s.c.byType("preview").length, 2);
  assert.deepEqual(s.page(), [".sidebar{display:none}"]);
  await s.client.call("session.cancel", { sessionId: s.sessionId });
  assert.deepEqual(s.page(), []);
});

test("the agent asks; the answer reaches the agent and the work goes on", async (t) => {
  const s = await openSession(t, ASK);
  await s.client.call("session.request", { sessionId: s.sessionId, text: "ask, then hide the sidebar" });
  const q = await s.c.waitFor("question");
  assert.match(q.question, /sidebar/);
  assert.deepEqual(q.choices, ["Left", "Right"]);
  await assert.rejects(s.client.call("session.answer", { sessionId: s.sessionId, id: "wrong", answer: "Left" }), /No question/);
  await s.client.call("session.answer", { sessionId: s.sessionId, id: q.id, answer: "Left" });
  await s.c.waitFor("done");
  const after = s.composition.agent.sdk.calls.find((c) => c.results.some((r) => /Left/.test(r.text)));
  assert.ok(after, "the model saw the answer as the ask_user result");
});

test("the one-time reopen: asked, granted, the app reopened, the change applied to the new process", async (t) => {
  const s = await openSession(t, { ...ASK, fakes: { webNeedsRelaunch: true } });
  await s.client.call("session.request", { sessionId: s.sessionId, text: "hide the sidebar" });
  const perm = await s.c.waitFor("permission");
  assert.equal(perm.permission.kind, "relaunch");
  assert.equal(perm.permission.app, "Spotify");
  await s.client.call("session.answer", { sessionId: s.sessionId, id: perm.id, grant: true });
  await s.c.waitFor("done");
  const calls = s.composition.targets._calls.relaunch;
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].spec.args, ["--remote-debugging-port=0"]);
  assert.equal(s.service.sessions.get(s.sessionId).target.pid, 4342, "the session follows the new process");
  assert.deepEqual(s.page(), [".sidebar{display:none}"]);
});

// Seen for real: asked to make Chrome see-through on a Mac, the agent's native
// attach was refused by macOS (Chrome is signed so no program gets in as
// installed), Morse never offered the copy it can make, and the run ended
// with nothing built.
test("a Mac app macOS won't let Morse into is reopened, after an OK, as a copy Morse can get into", async (t) => {
  const chrome = fakeTarget({ name: "Google Chrome", kind: "browser" });
  chrome.signing = { signed: true, hardened: true, getTaskAllow: false, sip: false };
  const copies = [];
  const copy = "/tmp/morse-shadow/abc/Google Chrome.app";
  const s = await openSession(t, { ...ASK, fakes: { targets: [chrome], nativeMac: true,
    shadow: async (target, opts) => { copies.push({ name: target.name, opts }); return { ok: true, shadowExe: `${copy}/Contents/MacOS/Google Chrome`, shadowBundle: copy }; } } });
  const session = s.service.sessions.get(s.sessionId);
  const attached = session.adapter("native");
  const perm = await s.c.waitFor("permission");
  assert.equal(perm.permission.kind, "relaunch");
  assert.match(perm.permission.message, /^macOS doesn't let other programs into Google Chrome as it's installed\. Morse can reopen Google Chrome as a copy it can get into: Google Chrome closes and the copy opens with the same data and your tabs\./);
  assert.match(perm.permission.message, /Reopen it as a copy \(the original isn't changed\)\?$/);
  await s.client.call("session.answer", { sessionId: s.sessionId, id: perm.id, grant: true });
  await attached;
  assert.deepEqual(copies, [{ name: "Google Chrome", opts: { keepDebugPort: false } }]);
  const calls = s.composition.targets._calls.relaunch;
  assert.equal(calls.length, 1);
  assert.equal(calls[0].spec.exe, `${copy}/Contents/MacOS/Google Chrome`);
  assert.deepEqual(calls[0].spec.args, ["--restore-last-session"], "the browser opens its last tabs again");
  assert.equal(session.target.exe, `${copy}/Contents/MacOS/Google Chrome`, "the session follows the copy");
});

test("an app macOS protects as part of the system: no copy is offered; the agent is told to build from outside", async (t) => {
  const messages = fakeTarget({ name: "Messages", kind: "native", exe: "/System/Applications/Messages.app/Contents/MacOS/Messages", bundle: "/System/Applications/Messages.app" });
  messages.signing = { signed: true, hardened: true, getTaskAllow: false, sip: true, sipEnabled: true };
  const s = await openSession(t, { ...ASK, fakes: { targets: [messages], nativeMac: true, shadow: async () => assert.fail("no copy of a system app") } });
  const session = s.service.sessions.get(s.sessionId);
  await assert.rejects(session.adapter("native"), (e) => /macOS protects Messages as part of the system/.test(e.message) && /\(ui\)/.test(e.message));
  assert.equal(s.c.byType("permission").length, 0);
  assert.equal(s.composition.targets._calls.relaunch.length, 0);
});

test("a refused reopen reaches the agent as a tool error and nothing changes", async (t) => {
  const s = await openSession(t, { ...ASK, fakes: { webNeedsRelaunch: true } });
  await s.client.call("session.request", { sessionId: s.sessionId, text: "hide the sidebar" });
  const perm = await s.c.waitFor("permission");
  await s.client.call("session.answer", { sessionId: s.sessionId, id: perm.id, grant: false });
  const done = await s.c.waitFor("done");
  assert.match(done.summary, /chose not to reopen/);
  assert.equal(s.c.byType("permission").length, 1, "a no is remembered for the session, not asked again");
  assert.equal(done.mod, undefined);
  assert.equal(s.composition.targets._calls.relaunch.length, 0);
  assert.deepEqual(s.page(), []);
});

// On autopilot (the default here, as for people) too: only the person can turn
// Accessibility on, so autopilot never answers for it.
test("macOS Accessibility: asked for before the app's controls are used, autopilot or not; once it's on, the feature is built", async (t) => {
  let ax = "off";
  const s = await openSession(t, { fakes: { uiAccessibility: () => ax } });
  await s.client.call("session.request", { sessionId: s.sessionId, text: "add a tea timer" });
  const perm = await s.c.waitFor("permission");
  assert.equal(perm.permission.kind, "accessibility");
  assert.equal(perm.permission.app, "Spotify");
  ax = "on"; // the person turned Morse on; the desktop answers once it is
  await s.client.call("session.answer", { sessionId: s.sessionId, id: perm.id, grant: true });
  const done = await s.c.waitFor("done");
  assert.ok(done.mod, "the feature was built");
  assert.equal(s.c.byType("permission").length, 1);
});

test("macOS Accessibility, Not now: remembered for the session, and the run still ends", async (t) => {
  const s = await openSession(t, { fakes: { uiAccessibility: "off" } });
  await s.client.call("session.request", { sessionId: s.sessionId, text: "add a tea timer" });
  const perm = await s.c.waitFor("permission");
  assert.equal(perm.permission.kind, "accessibility");
  await s.client.call("session.answer", { sessionId: s.sessionId, id: perm.id, grant: false });
  const done = await s.c.waitFor("done");
  assert.ok(done.mod, "the run goes on without it: an overlay part is still made");
  assert.equal(s.c.byType("permission").length, 1);
  assert.ok(s.service.sessions.get(s.sessionId)._refused.has("accessibility"), "a no stands for the rest of the session");
});

test("macOS Accessibility already on: nothing is asked", async (t) => {
  const s = await openSession(t, { fakes: { uiAccessibility: "on" } });
  await s.client.call("session.request", { sessionId: s.sessionId, text: "add a tea timer" });
  assert.ok((await s.c.waitFor("done")).mod);
  assert.equal(s.c.byType("permission").length, 0);
});

test("a failed run ends in an honest error, and the session can try again", async (t) => {
  const s = await openSession(t);
  await s.client.call("session.request", { sessionId: s.sessionId, text: "fail to find it" });
  const err = await s.c.waitFor("error");
  assert.match(err.message, /Couldn't find/);
  const mark = s.c.mark();
  await s.client.call("session.request", { sessionId: s.sessionId, text: "hide the sidebar" });
  await s.c.waitFor("done", { from: mark });
});

test("one request at a time per session", async (t) => {
  let open; const gate = new Promise((r) => (open = r));
  const s = await openSession(t, { fakes: { gate } });
  await s.client.call("session.request", { sessionId: s.sessionId, text: "hide the sidebar slow" });
  await s.c.waitFor("preview");
  await assert.rejects(s.client.call("session.request", { sessionId: s.sessionId, text: "again" }), (e) => e.code === RPC.busy);
  open();
  await s.c.waitFor("done");
});

test("cancel mid-run reverts the preview, and the old run can't change the app afterwards", async (t) => {
  let open; const gate = new Promise((r) => (open = r));
  const s = await openSession(t, { fakes: { gate } });
  await s.client.call("session.request", { sessionId: s.sessionId, text: "hide the sidebar slow" });
  await s.c.waitFor("preview");
  assert.equal(s.page().length, 1);
  await s.client.call("session.cancel", { sessionId: s.sessionId });
  await s.c.waitFor("cancelled");
  assert.deepEqual(s.page(), []);
  open(); // the stuck model call returns and tries to preview again
  await waitUntil(() => s.composition.agent.sdk.calls.some((c) => c.step === 2), 2000, "the late call ran").catch(() => {});
  await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(s.page(), [], "a late mod_preview from the cancelled run was refused");
  assert.equal(s.c.byType("preview").length, 1);
});

test("mod_save from the agent names the preview; only the person's Keep saves it", async (t) => {
  const s = await openSession(t);
  await s.client.call("session.request", { sessionId: s.sessionId, text: "hide the sidebar and name it" });
  const done = await s.c.waitFor("done");
  assert.equal(done.mod.title, "Hide the sidebar for good");
  assert.equal((await s.client.call("mods.list")).length, 0, "nothing saved yet");
  const kept = await s.client.call("session.keep", { sessionId: s.sessionId });
  assert.equal(kept.title, "Hide the sidebar for good");
});

test("a backend part needs its feature deployed, then applies with the mod", async (t) => {
  const s = await openSession(t);
  await s.client.call("session.request", { sessionId: s.sessionId, text: "backend csv export" });
  const preview = await s.c.waitFor("preview");
  assert.ok(preview.mod.parts.some((p) => p.kind === "backend" && p.feature === "csv-export"));
  assert.deepEqual((await s.client.call("backend.status")).features, ["csv-export"]);
  const started = await s.client.call("backend.start");
  assert.equal(started.token, undefined, "the bearer token never leaves the daemon");
});

test("a feature's sites and secrets: the first deploy asks the person, the same again doesn't, more asks for the new ones", async (t) => {
  const s = await openSession(t, ASK);
  // First time: the overlay's permission prompt, with what the feature asks for.
  await s.client.call("session.request", { sessionId: s.sessionId, text: "weather in the sidebar" });
  const ask = await s.c.waitFor("permission");
  assert.deepEqual(ask.permission, { kind: "feature", feature: "Weather", hosts: ["api.weather.example"], secrets: ["weather_key"], saved: [], labels: { weather_key: "weather_key" } });
  assert.deepEqual((await s.client.call("backend.status")).features, [], "nothing is deployed before the person answers");
  await s.client.call("session.answer", { sessionId: s.sessionId, id: ask.id, grant: true, secrets: { weather_key: " k-123 ", other: "not asked for" } });
  await s.c.waitFor("done");
  assert.deepEqual((await s.client.call("backend.status")).features, ["weather"]);
  assert.deepEqual(s.composition.backend._secrets, { weather_key: "k-123" }, "only the secrets it asked for, as typed");

  // The same again: no prompt.
  let mark = s.c.mark();
  await s.client.call("session.request", { sessionId: s.sessionId, text: "weather again" });
  await s.c.waitFor("done", { from: mark });
  assert.equal(s.c.byType("permission").length, 1, "asked once");

  // One more site: asked again, for that site only.
  mark = s.c.mark();
  await s.client.call("session.request", { sessionId: s.sessionId, text: "more weather" });
  const again = await s.c.waitFor("permission", { from: mark });
  assert.deepEqual(again.permission, { kind: "feature", feature: "Weather", hosts: ["tiles.weather.example"], secrets: [], saved: [], labels: {} });
  await s.client.call("session.answer", { sessionId: s.sessionId, id: again.id, grant: true });
  await s.c.waitFor("done", { from: mark });
  // Clean up the key and grant so later tests in this shared MORSE_HOME start without weather_key.
  await s.client.call("keys.remove", { name: "weather_key" });
  await fs.rm(path.join(process.env.MORSE_HOME, "backend", "granted.json"), { force: true });
});

test("a feature's commands, folders and npm packages are on the person's card; allowed once, a new command asks again", async (t) => {
  const s = await openSession(t, ASK);
  await s.client.call("session.request", { sessionId: s.sessionId, text: "convert videos" });
  const ask = await s.c.waitFor("permission");
  assert.equal(ask.permission.kind, "feature");
  assert.deepEqual(ask.permission.commands, ["ffmpeg"]);
  assert.deepEqual(ask.permission.paths, ["/Users/x/Movies"], "host_exec alone can run there, so the folder is shown");
  assert.equal(ask.permission.packages, true);
  assert.deepEqual((await s.client.call("backend.status")).features, [], "nothing deployed before the person answers");
  await s.client.call("session.answer", { sessionId: s.sessionId, id: ask.id, grant: true });
  await s.c.waitFor("done");
  const grants = JSON.parse(await fs.readFile(path.join(process.env.MORSE_HOME, "backend", "granted.json"), "utf8"));
  assert.deepEqual(grants.convert, { hosts: [], secrets: [], commands: ["ffmpeg"], paths: ["/Users/x/Movies"], packages: true });

  let mark = s.c.mark();
  await s.client.call("session.request", { sessionId: s.sessionId, text: "convert again" });
  await s.c.waitFor("done", { from: mark });
  assert.equal(s.c.byType("permission").length, 1, "the same again: not asked");

  mark = s.c.mark();
  await s.client.call("session.request", { sessionId: s.sessionId, text: "convert more" });
  const again = await s.c.waitFor("permission", { from: mark });
  assert.deepEqual(again.permission.commands, ["sox"], "only the new command");
  assert.equal(again.permission.paths, undefined);
  assert.equal(again.permission.packages, undefined);
  await s.client.call("session.answer", { sessionId: s.sessionId, id: again.id, grant: false });
  await s.c.waitFor("done", { from: mark });
  const after = JSON.parse(await fs.readFile(path.join(process.env.MORSE_HOME, "backend", "granted.json"), "utf8"));
  assert.deepEqual(after.convert.commands, ["ffmpeg"], "a no allows nothing new");
});

test("hearing the app: a feature that asks for app_audio is allowed by the person once, for this app only", async (t) => {
  const s = await openSession(t, ASK);
  await s.client.call("session.request", { sessionId: s.sessionId, text: "lyrics for songs without any" });
  const ask = await s.c.waitFor("permission");
  assert.deepEqual(ask.permission.hear, { app: s.target.name, words: `Hear ${s.target.name}'s sound while this feature is on` });
  assert.deepEqual(ask.permission.hosts, []);
  await s.client.call("session.answer", { sessionId: s.sessionId, id: ask.id, grant: true });
  await s.c.waitFor("done");
  const { audioGrants, appKey } = await import("../../src/audio/index.js");
  assert.equal(await audioGrants.allows("lyrics", appKey(s.target)), true);
  assert.equal(await audioGrants.allows("lyrics", "some.other.app"), false, "only the app it was allowed for");
  // The same again: not asked twice.
  const mark = s.c.mark();
  await s.client.call("session.request", { sessionId: s.sessionId, text: "lyrics again" });
  await s.c.waitFor("done", { from: mark });
  assert.equal(s.c.byType("permission").length, 1);
  // Removing the feature takes it away.
  await s.client.call("backend.removeFeature", { id: "lyrics" }).catch(() => {});
  await audioGrants.dropFeature("lyrics");
  assert.equal(await audioGrants.allows("lyrics", appKey(s.target)), false);
});

test("hearing the app refused: nothing is deployed, nothing is allowed, and the model is told", async (t) => {
  const s = await openSession(t, ASK);
  await s.client.call("session.request", { sessionId: s.sessionId, text: "lyrics please" });
  const ask = await s.c.waitFor("permission");
  await s.client.call("session.answer", { sessionId: s.sessionId, id: ask.id, grant: false });
  await s.c.waitFor("done");
  const { audioGrants, appKey } = await import("../../src/audio/index.js");
  assert.equal(await audioGrants.allows("lyrics", appKey(s.target)), false);
  assert.ok(s.composition.agent.sdk.calls.some((c) => c.results.some((r) => /didn't allow Synced lyrics to hear/.test(r.text))));
});

test("saved keys: the Keys page saves one, a feature uses it without typing it again, removing it takes it away", async (t) => {
  const s = await openSession(t, ASK);
  const KEY = "sk-proj-SAVEDKEY-0123456789abcdef";
  // The Keys page: bad names are plain words; a value never comes back.
  await assert.rejects(s.client.call("keys.set", { name: "has space", value: KEY }), /letters, digits/);
  await assert.rejects(s.client.call("keys.set", { name: "openai_api_key", value: "   " }), /Paste the key first/);
  assert.deepEqual(await s.client.call("keys.set", { name: "openai_api_key", value: KEY, provider: "openai" }), { ok: true, name: "openai_api_key" });
  const listed = await s.client.call("keys.list");
  const mine = (l) => l.keys.find((k) => k.name === "openai_api_key"); // other tests share this test home
  assert.deepEqual([mine(listed).provider, mine(listed).label, mine(listed).hint, mine(listed).usedBy], ["openai", "OpenAI key", "…cdef", []]);
  assert.ok(listed.providers.some((p) => p.id === "anthropic" && p.name === "anthropic_api_key"));
  assert.ok(["keychain", "file"].includes(listed.protection));
  assert.ok(!JSON.stringify(listed).includes(KEY), "keys.list never carries a value");

  // A feature that asks for it: the bar offers the saved key, nothing to type.
  await s.client.call("session.request", { sessionId: s.sessionId, text: "translate the chat" });
  const ask = await s.c.waitFor("permission");
  assert.deepEqual(ask.permission.saved, ["openai_api_key"]);
  assert.deepEqual(ask.permission.labels, { openai_api_key: "OpenAI key" });
  const before = s.composition.backend._refreshed.n;
  await s.client.call("session.answer", { sessionId: s.sessionId, id: ask.id, grant: true });
  await s.c.waitFor("done");
  assert.ok(s.composition.backend._refreshed.n > before, "the server got the new set of keys");
  assert.deepEqual(mine(await s.client.call("keys.list")).usedBy, [{ id: "translate", title: "translate" }]);
  // Morse's model sees the name, never the value.
  const seen = JSON.stringify(s.composition.agent.sdk.calls);
  assert.ok(!seen.includes(KEY), "the key never reaches the model");
  assert.ok(!JSON.stringify(s.c.events).includes(KEY), "nor any event");

  // Removing it: the feature loses it, and the page says which.
  assert.deepEqual(await s.client.call("keys.remove", { name: "openai_api_key" }), { ok: true, revoked: ["translate"] });
  assert.equal(mine(await s.client.call("keys.list")), undefined);
  const grants = JSON.parse(await fs.readFile(path.join(process.env.MORSE_HOME, "backend", "granted.json"), "utf8"));
  assert.deepEqual(grants.translate.secrets, [], "the grant went with it");
});

test("out of credits reaches the overlay with its code (it offers Add credits); other failures carry none", async (t) => {
  const { createCredits } = await import("../../src/billing/credits.js");
  // No credits left: the runner refuses the request before asking the model, with its code.
  const s = await openSession(t, { credits: createCredits({ file: path.join(process.env.MORSE_HOME, "empty-credits.json"), starter: 0 }) });
  await s.client.call("session.request", { sessionId: s.sessionId, text: "add a word count" });
  const err = await s.c.waitFor("error");
  assert.equal(err.code, "out_of_credits");
  assert.match(err.message, /out of credits/);
  const s2 = await openSession(t);
  await s2.client.call("session.request", { sessionId: s2.sessionId, text: "fail please" });
  const other = await s2.c.waitFor("error");
  assert.equal(other.code, undefined);
});

test("a feature's sites refused: it isn't deployed, and the model is told why", async (t) => {
  const s = await openSession(t, ASK);
  await s.client.call("session.request", { sessionId: s.sessionId, text: "radar" });
  const ask = await s.c.waitFor("permission");
  assert.deepEqual(ask.permission.hosts, ["radar.example"]);
  await s.client.call("session.answer", { sessionId: s.sessionId, id: ask.id, grant: false });
  await s.c.waitFor("done");
  assert.deepEqual((await s.client.call("backend.status")).features, []);
  const told = s.composition.agent.sdk.calls.find((c) => c.results.some((r) => /didn't allow Radar to connect to radar\.example/.test(r.text)));
  assert.ok(told, "the deploy's error reached the model");
  // Refused isn't remembered as allowed: the next deploy asks again.
  const mark = s.c.mark();
  await s.client.call("session.request", { sessionId: s.sessionId, text: "radar please" });
  await s.c.waitFor("permission", { from: mark });
});

test("undo takes a feature the agent deployed for the change off the Morse Backend; keep leaves it", async (t) => {
  const s = await openSession(t);
  await s.client.call("session.request", { sessionId: s.sessionId, text: "backend csv export" });
  await s.c.waitFor("done");
  assert.deepEqual((await s.client.call("backend.status")).features, ["csv-export"]);
  await s.client.call("session.undo", { sessionId: s.sessionId });
  assert.deepEqual((await s.client.call("backend.status")).features, [], "undo removed the new feature (and its data)");

  // Asked again and kept: the feature stays, even after the session closes.
  const mark = s.c.mark();
  await s.client.call("session.request", { sessionId: s.sessionId, text: "backend csv export" });
  await s.c.waitFor("done", { from: mark });
  const kept = await s.client.call("session.keep", { sessionId: s.sessionId });
  // Seen for real: the kept mod pointed at the session's workspace folder, gone
  // once the session closed, so the mod failed to come back after a restart.
  const part = kept.parts.find((p) => p.kind === "backend");
  assert.deepEqual(part, { kind: "backend", feature: "csv-export" }, "a saved mod names its feature by id, not by a workspace folder");
  await s.client.call("session.close", { sessionId: s.sessionId });
  assert.deepEqual((await s.client.call("backend.status")).features, ["csv-export"]);
});

test("closing a session without Keep removes the features its agent deployed new, not ones that were there", async (t) => {
  const s = await openSession(t);
  await s.composition.backend.deployFeature("/x/existing");
  await s.client.call("session.request", { sessionId: s.sessionId, text: "backend csv export" });
  await s.c.waitFor("done");
  await s.client.call("session.close", { sessionId: s.sessionId });
  assert.deepEqual((await s.client.call("backend.status")).features, ["existing"]);
});

test("removing a kept mod removes the Morse Backend features only it used, with their data", async (t) => {
  const { client, composition, stop } = await startTestService();
  t.after(stop);
  for (const f of ["solo", "shared", "other"]) await composition.backend.deployFeature(`/x/${f}`);
  const base = { morse: 2, request: "t", createdAt: new Date().toISOString(), match: { id: "app:spotify", name: "Spotify" }, active: true };
  await client.call("mods.save", { mod: { ...base, id: "a", title: "A", parts: [{ kind: "backend", feature: "solo" }, { kind: "backend", feature: "shared" }, { kind: "web", js: "1" }] } });
  await client.call("mods.save", { mod: { ...base, id: "b", title: "B", parts: [{ kind: "backend", feature: "shared" }, { kind: "web", js: "2" }] } });
  const r = await client.call("mods.remove", { id: "a" });
  assert.deepEqual(r.removedFeatures, ["solo"]);
  assert.deepEqual((await client.call("backend.status")).features.sort(), ["other", "shared"], "a feature another mod uses, and one no mod named, stay");
  await client.call("mods.remove", { id: "b" });
  assert.deepEqual((await client.call("backend.status")).features, ["other"]);
});

test("settings: the model chosen is what the run uses; bad values and the old agent choice are refused", async (t) => {
  const s = await openSession(t);
  const changes = [];
  s.client.on((m, p) => { if (m === "settings.changed") changes.push(p); });
  const next = await s.client.call("settings.set", { model: "gpt-6-luna", hotkey: "Ctrl+Alt+KeyM" });
  assert.equal(next.effectiveHotkey, "Ctrl+Alt+KeyM");
  await waitUntil(() => changes.length === 1, 1000, "settings.changed");
  await s.client.call("session.request", { sessionId: s.sessionId, text: "hide the sidebar" });
  await s.c.waitFor("done");
  assert.equal(s.composition.agent.runs[0].model, "gpt-6-luna");
  await assert.rejects(s.client.call("settings.set", { model: "no spaces allowed" }), /Invalid value for model/);
  await assert.rejects(s.client.call("settings.set", { agent: "codex" }), /Unknown setting: agent/);
  assert.equal((await s.client.call("settings.get")).model, "gpt-6-luna", "a refused write changes nothing");
  assert.equal((await s.client.call("settings.get")).agent, undefined);
});

test("mods API: invalid mods are refused; export → import round-trips with a new id", async (t) => {
  const { client, stop } = await startTestService();
  t.after(stop);
  await assert.rejects(client.call("mods.save", { mod: { morse: 2, id: "x", parts: [] } }), (e) => e.code === RPC.invalidParams && /no parts/.test(e.message));
  await assert.rejects(client.call("mods.import", { payload: "{not json" }), (e) => e.code === RPC.invalidParams);
  await assert.rejects(client.call("mods.remove", { id: "ghost" }), /No mod ghost/);
  const mod = { morse: 2, id: "m1", title: "Test", request: "t", createdAt: new Date().toISOString(), match: { id: "app:spotify", name: "Spotify" }, parts: [{ kind: "web", css: "a{}" }], active: true };
  await client.call("mods.save", { mod });
  const json = await client.call("mods.export", { id: "m1" });
  const imported = await client.call("mods.import", { payload: json });
  assert.notEqual(imported.id, "m1");
  assert.equal((await client.call("mods.list")).length, 2);
});

test("doctor over the socket", async (t) => {
  const { client, stop } = await startTestService();
  t.after(stop);
  const d = await client.call("doctor");
  assert.equal(d.rows.find((r) => r.label === "rea").ok, true);
});

test("watcher: saved mods come back when their app runs, and go when it exits", async (t) => {
  const targets = [fakeTarget()];
  const comp = fakeComposition({ targets });
  await comp.mods.save({ morse: 2, id: "mw", title: "Hide ads", request: "", createdAt: "2026-01-01", active: true, match: { id: "app:spotify" }, parts: [{ kind: "web", css: ".ad{display:none}" }] });
  const { service, stop } = await startTestService({ composition: comp, watchInterval: 30 });
  t.after(stop);
  await waitUntil(() => comp.adapters._page("app:spotify").length === 1, 2000, "applied on start");
  targets.length = 0;
  await waitUntil(() => service.watcher.tracked === 0, 2000, "cleaned up on exit");
  // exited() forgets the entry first, then detaches: wait for the detach itself (seen racing on Windows)
  await waitUntil(() => comp.adapters._detaches >= 1, 2000, "detached on exit");
  // A quick exit after apply counts against the mod; two of them turn it off.
  targets.push(fakeTarget());
  await waitUntil(() => service.watcher.tracked === 1, 2000, "re-applied");
  targets.length = 0;
  await waitUntil(async () => (await comp.mods.get("mw")).active === false || (await comp.mods.get("mw"))._state?.disabledBySafeStart, 2000, "safe start");
  assert.equal((await comp.mods.get("mw"))._state.crashes, 2);
});

test("watcher: a mod whose code fails is turned off; an unreachable app is retried later, not punished", async (t) => {
  const comp = fakeComposition({ nativeUnavailable: true });
  await comp.mods.save({ morse: 2, id: "bad", title: "Bad", request: "", createdAt: "2026-01-01", active: true, match: { id: "app:spotify" }, parts: [{ kind: "web", js: "throw 1" }] });
  await comp.mods.save({ morse: 2, id: "far", title: "Far", request: "", createdAt: "2026-01-02", active: true, match: { id: "app:spotify" }, parts: [{ kind: "native", target: { kind: "export", module: "a", symbol: "b" }, action: { kind: "observe", onEnter: "1" } }] });
  const { stop } = await startTestService({ composition: comp, watchInterval: 30 });
  t.after(stop);
  await waitUntil(async () => (await comp.mods.get("bad")).active === false, 2000, "bad turned off");
  await new Promise((r) => setTimeout(r, 150));
  assert.equal((await comp.mods.get("far")).active, true);
  assert.equal(comp.adapters._log.filter(([n, op]) => n === "native" && op === "apply").length, 0);
});

// Seen for real: a browser kept a web feature, the person closed it and opened
// it again the usual way (no debugging port), and the feature never came back.
test("watcher: a kept change the person let Morse reopen the app for comes back after they restart it", async (t) => {
  const comp = fakeComposition({ webNeedsRelaunch: true });
  const base = { morse: 2, request: "", createdAt: "2026-01-01", active: true, match: { id: "app:spotify" } };
  await comp.mods.save({ ...base, id: "asked", title: "Asked", parts: [{ kind: "web", css: ".a{}" }], reopen: true });
  const { service, stop } = await startTestService({ composition: comp, watchInterval: 30 });
  t.after(stop);
  await waitUntil(() => comp.adapters._page("app:spotify").length === 1, 2000, "reopened and applied");
  assert.equal(comp.targets._calls.relaunch.length, 1, "reopened once");
  assert.deepEqual(service.watcher.instances().map((i) => i.pid), [4342], "the watcher follows the reopened process");
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(comp.targets._calls.relaunch.length, 1, "and not again");
});

test("watcher: without that consent the app is never reopened, and the mod waits", async (t) => {
  const comp = fakeComposition({ webNeedsRelaunch: true });
  await comp.mods.save({ morse: 2, id: "plain", title: "Plain", request: "", createdAt: "2026-01-01", active: true, match: { id: "app:spotify" }, parts: [{ kind: "web", css: ".a{}" }] });
  const { stop } = await startTestService({ composition: comp, watchInterval: 30 });
  t.after(stop);
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(comp.targets._calls.relaunch.length, 0);
  assert.equal((await comp.mods.get("plain")).active, true, "not punished");
});

test("keep records the person's reopen consent on the mod; export leaves it out", async (t) => {
  const s = await openSession(t, { ...ASK, fakes: { webNeedsRelaunch: true } });
  await s.client.call("session.request", { sessionId: s.sessionId, text: "hide the sidebar" });
  const perm = await s.c.waitFor("permission");
  assert.equal(perm.permission.again, true, "the prompt says a kept change reopens the app again");
  await s.client.call("session.answer", { sessionId: s.sessionId, id: perm.id, grant: true });
  await s.c.waitFor("done");
  const kept = await s.client.call("session.keep", { sessionId: s.sessionId });
  assert.equal(kept.reopen, true);
  const exported = JSON.parse(await s.client.call("mods.export", { id: kept.id }));
  assert.equal(exported.mod.reopen, undefined);
});

test("watcher idle cost: no saved mods, no process listing; an unchanged app set is listed once", async (t) => {
  const comp = fakeComposition();
  const { service, stop } = await startTestService({ composition: comp });
  t.after(stop);
  for (let i = 0; i < 5; i++) await service.watcher.tick();
  assert.equal(comp.targets._calls.processes, 0);
  await comp.mods.save({ morse: 2, id: "m", title: "M", request: "", createdAt: "2026-01-01", active: true, match: { id: "app:slack" }, parts: [{ kind: "web", css: "b{}" }] });
  service.watcher.invalidate();
  for (let i = 0; i < 5; i++) await service.watcher.tick();
  assert.equal(comp.targets._calls.processes, 5);
  assert.equal(comp.targets._calls.list, 1);
});

test("idle sessions are closed and leave the app as it was", async (t) => {
  const s = await openSession(t, { sessionIdleMs: 1 });
  await s.client.call("session.request", { sessionId: s.sessionId, text: "hide the sidebar" });
  await s.c.waitFor("done");
  assert.equal(s.page().length, 1);
  await new Promise((r) => setTimeout(r, 5));
  await s.service.sessions.sweep();
  assert.equal(s.service.sessions.count(), 0);
  assert.deepEqual(s.page(), []);
  assert.equal(s.composition.adapters._attaches, s.composition.adapters._detaches);
});

test("shutdown reverts previews and kept mods, detaches everything, and removes the socket", async (t) => {
  const s = await openSession(t);
  await s.client.call("session.request", { sessionId: s.sessionId, text: "hide the sidebar" });
  await s.c.waitFor("done");
  await s.client.call("session.keep", { sessionId: s.sessionId });
  const other = await s.client.call("session.open", { pid: 5000 });
  const c2 = collect(s.client, other.sessionId);
  await s.client.call("session.request", { sessionId: other.sessionId, text: "dim the header" });
  await c2.waitFor("done");
  assert.equal(s.composition.adapters._page("app:slack").length, 1);
  await s.service.stop();
  assert.deepEqual(s.page(), []);
  assert.deepEqual(s.composition.adapters._page("app:slack"), []);
  assert.equal(s.composition.adapters._attaches, s.composition.adapters._detaches);
  await assert.rejects(fs.stat(s.sock));
  await assert.rejects(fs.stat(s.sock + ".lock"));
});

test("a second daemon on the same socket refuses to start; the first keeps serving", async (t) => {
  const s = await startTestService();
  t.after(s.stop);
  const { createService } = await import("../../src/service/service.js");
  const second = await createService({ composition: fakeComposition(), socketPath: s.sock, settings: s.settings });
  await assert.rejects(second.start(), (e) => e.code === "ALREADY_RUNNING");
  assert.equal((await s.client.call("status")).version, VERSION);
  assert.ok((await fs.stat(path.dirname(s.sock))).isDirectory());
});

test("screenshot: the page when the web adapter is attached, else the ui adapter's own reason", async (t) => {
  const s = await openSession(t);
  const sess = s.service.sessions.get(s.sessionId);
  const deps = sess.agentDeps("look");
  await assert.rejects(deps.sessions.ui.screenshot(), /No screen capture on this machine \(fake\)/);
  await deps.sessions.web.inspect({ what: "outline" });
  assert.deepEqual(await deps.sessions.ui.screenshot(), { mime: "image/png", base64: "iVBORw0KGgo=" });
});

test("the Morse account reaches the agent, so Morse's models can run through Morse's server", async (t) => {
  const account = { signedIn: async () => true, accessToken: async () => "token" };
  const s = await openSession(t, { account });
  const deps = s.service.sessions.get(s.sessionId).agentDeps("look");
  assert.equal(deps.account, account);
  // Without one passed in, it's the service's own account: here accounts aren't
  // set up (no SUPABASE_URL), so it is signed out and the cloud runner isn't used.
  const bare = await openSession(t);
  const own = bare.service.sessions.get(bare.sessionId).agentDeps("x").account;
  assert.equal(typeof own.accessToken, "function");
  assert.equal(await own.signedIn(), false);
});

test("a follow-up sent while the last run is still closing is not ended by that run", async (t) => {
  // A run that says done, then takes a while to close its stream (as a real
  // one does while it saves the conversation).
  const comp = fakeComposition();
  const gates = [];
  comp.agent.runAgent = () => {
    let open; const gate = new Promise((r) => (open = r)); gates.push(open);
    return { cancel() { open(); }, async *[Symbol.asyncIterator]() { yield { type: "done", summary: "ok" }; await gate; yield { type: "exit", code: 0 }; } };
  };
  const s = await openSession(t, { composition: comp });
  await s.client.call("session.request", { sessionId: s.sessionId, text: "one" });
  await s.c.waitFor("done");
  const mark = s.c.mark();
  const second = s.client.call("session.request", { sessionId: s.sessionId, text: "two" });
  await new Promise((r) => setTimeout(r, 50));
  gates[0]();                       // the first run's stream closes now, after the second turn began
  await second;
  await s.c.waitFor("done", { from: mark });
  gates[1]();
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(s.c.byType("error"), []);
});

// Seen for real: a run built a glass look with its own switch, previewed it, and
// hit its 60-step cap while checking it. The bar said "Didn't work" and the
// change sat in the app with nothing to keep or undo it.
test("a run stopped at its step cap after previewing ends with that change to keep or undo, not an error", async (t) => {
  const comp = fakeComposition();
  let previewed = true;
  comp.agent.runAgent = ({ deps }) => ({ cancel() {}, async *[Symbol.asyncIterator]() {
    if (previewed) await deps.mods.preview([{ kind: "web", css: "main{backdrop-filter:blur(8px)}" }]);
    yield { type: "error", message: "Morse stopped this request after 60 steps without finishing.", limit: "steps", usage: { steps: 60, credits: 120 } };
    yield { type: "exit", code: null, reason: "error" };
  } });
  const s = await openSession(t, { composition: comp });
  await s.client.call("session.request", { sessionId: s.sessionId, text: "make it glass" });
  const done = await s.c.waitFor("done");
  assert.match(done.summary, /^Morse stopped this request after 60 steps without finishing\. What it built so far is showing in the app: try it, then keep it or undo it\./);
  assert.equal(done.stoppedEarly, true);
  assert.equal(done.mod.parts[0].kind, "web");
  assert.deepEqual(s.c.byType("error"), []);
  // Undo takes it back, as after any preview.
  const applies = () => comp.adapters._log.filter(([, op]) => op === "revert").length;
  const before = applies();
  await s.client.call("session.undo", { sessionId: s.sessionId });
  assert.equal(applies(), before + 1);

  // With nothing previewed, the same stop is still an error.
  previewed = false;
  const mark = s.c.mark();
  await s.client.call("session.request", { sessionId: s.sessionId, text: "again" });
  const err = await s.c.waitFor("error", { from: mark });
  assert.match(err.message, /after 60 steps without finishing/);
});

// With no cap on a request's steps, the credits running out is the usual way a
// long request ends early. Same rule: a change that is showing is the person's
// to keep or undo.
test("a run that ran out of credits after previewing ends with that change to keep or undo", async (t) => {
  const comp = fakeComposition();
  let previewed = true;
  comp.agent.runAgent = ({ deps }) => ({ cancel() {}, async *[Symbol.asyncIterator]() {
    if (previewed) await deps.mods.preview([{ kind: "web", css: "main{backdrop-filter:blur(8px)}" }]);
    yield { type: "error", message: "You're out of credits. Add credits in Morse's settings to keep going.", code: "out_of_credits", usage: { steps: 140, credits: 250 } };
    yield { type: "exit", code: null, reason: "error" };
  } });
  const s = await openSession(t, { composition: comp });
  await s.client.call("session.request", { sessionId: s.sessionId, text: "make it glass" });
  const done = await s.c.waitFor("done");
  assert.match(done.summary, /^You're out of credits\. Add credits in Morse's settings to keep going\. What it built so far is showing in the app: try it, then keep it or undo it\./);
  assert.equal(done.stoppedEarly, true);
  assert.equal(done.mod.parts[0].kind, "web");
  assert.deepEqual(s.c.byType("error"), []);

  await s.client.call("session.undo", { sessionId: s.sessionId });

  // With nothing previewed it is the error the overlay answers with a way to add credits.
  previewed = false;
  const mark = s.c.mark();
  await s.client.call("session.request", { sessionId: s.sessionId, text: "again" });
  const err = await s.c.waitFor("error", { from: mark });
  assert.equal(err.code, "out_of_credits");
});

test("watcher: each running instance of an app gets its saved mods; helper processes are not instances", async (t) => {
  const comp = fakeComposition();
  const exe = "/usr/lib/firefox/firefox";
  const inst = (pid) => ({ ...fakeTarget({ pid, exe }), pids: [pid, pid + 1] });
  const running = [inst(4242)];
  const app = () => ({ ...fakeTarget({ pid: 4242, exe }), pids: running.flatMap((i) => i.pids) });
  comp.targets.list = async () => [app()];
  comp.targets.fromPid = async (pid) => running.find((i) => i.pids.includes(pid)) || Promise.reject(new Error("gone"));
  comp.targets.processes = async () => [{ pid: 1, ppid: 0, exe: "", cmd: "/sbin/init" }, ...running.flatMap((i) => [
    { pid: i.pid, ppid: 1, exe: "", cmd: exe },
    { pid: i.pid + 1, ppid: i.pid, exe: "", cmd: `${exe} -contentproc -childID 1 -isForBrowser` },
  ])];
  await comp.mods.save({ morse: 2, id: "m", title: "M", request: "", createdAt: "2026-01-01", active: true, match: { id: "app:spotify" }, parts: [{ kind: "web", css: "x{}" }] });
  const { service, stop } = await startTestService({ composition: comp });
  t.after(stop);
  await service.watcher.tick();
  assert.deepEqual(service.watcher.instances().map((i) => i.pid), [4242], "the content process is not an instance");
  running.push(inst(6000));                   // the person starts a second one
  await service.watcher.tick();
  await service.watcher.tick();
  assert.deepEqual(service.watcher.instances().map((i) => i.pid).sort(), [4242, 6000]);
  assert.equal(comp.adapters._log.filter(([, op]) => op === "apply").length, 2);
});

// Seen for real while measuring native runs side by side: one session's kept
// mod went into another desktop's calculator (another X display), and that
// person's agent found someone else's feature already there.
test("watcher: an instance on another desktop session gets nothing", async (t) => {
  const comp = fakeComposition();
  const exe = "/usr/bin/calc";
  const inst = (pid) => ({ ...fakeTarget({ pid, exe }), pids: [pid] });
  const running = [inst(4242), inst(6000)];
  comp.targets.list = async () => [{ ...fakeTarget({ pid: 4242, exe }), pids: [4242, 6000] }];
  comp.targets.fromPid = async (pid) => running.find((i) => i.pid === pid) || Promise.reject(new Error("gone"));
  comp.targets.processes = async () => [{ pid: 1, ppid: 0, exe: "", cmd: "/sbin/init" }, ...running.map((i) => ({ pid: i.pid, ppid: 1, exe: "", cmd: exe }))];
  comp.targets.sameSession = (pid) => pid !== 6000;
  await comp.mods.save({ morse: 2, id: "m", title: "M", request: "", createdAt: "2026-01-01", active: true, match: { id: "app:spotify" }, parts: [{ kind: "web", css: "x{}" }] });
  const { service, stop } = await startTestService({ composition: comp });
  t.after(stop);
  await service.watcher.tick();
  await service.watcher.tick();
  assert.deepEqual(service.watcher.instances().map((i) => i.pid), [4242]);
});

test("closing a session stops its REA pass", async (t) => {
  const comp = fakeComposition({ cachedDossier: false });
  let signal = null;
  comp.rea.buildDossier = (_t, o) => { signal = o.signal; return new Promise(() => {}); };
  const s = await openSession(t, { composition: comp });
  await waitUntil(() => signal, 1000, "REA pass started");
  assert.equal(signal.aborted, false);
  await s.client.call("session.close", { sessionId: s.sessionId });
  assert.equal(signal.aborted, true);
});

// Seen on the Windows runner: each pass's own PowerShell (and its console host)
// showed up in the next listing as a new "app", so every pass re-listed and
// re-classified everything, and a toggled-off mod took over 10s to come off.
// Listing processes is slow on Windows (PowerShell). A mod turned off comes
// off the page without waiting for a listing, and passes don't queue up
// behind each other when one takes longer than the interval.
test("watcher: a mod turned off comes off at once, even while listing processes is slow", async (t) => {
  const targets = [fakeTarget()];
  const comp = fakeComposition({ targets });
  await comp.mods.save({ morse: 2, id: "mt", title: "Hide ads", request: "", createdAt: "2026-01-01", active: true, match: { id: "app:spotify" }, parts: [{ kind: "web", css: ".ad{display:none}" }] });
  const { service, client, stop } = await startTestService({ composition: comp, watchInterval: 60_000 });
  t.after(stop);
  await waitUntil(() => comp.adapters._page("app:spotify").length === 1, 2000, "applied on start");
  const base = comp.targets.processes;
  comp.targets.processes = async () => { await new Promise((r) => setTimeout(r, 3000)); return base(); };
  const t0 = Date.now();
  await client.call("mods.toggle", { id: "mt", active: false });
  await waitUntil(() => comp.adapters._page("app:spotify").length === 0, 2000, "off before the slow listing ends");
  assert.ok(Date.now() - t0 < 2000, `took ${Date.now() - t0} ms`);
});

test("watcher: a mod turned off while a pass is busy listing apps comes off at once, and that pass doesn't put it back", async (t) => {
  const targets = [fakeTarget()];
  const comp = fakeComposition({ targets });
  await comp.mods.save({ morse: 2, id: "mb", title: "Hide ads", request: "", createdAt: "2026-01-01", active: true, match: { id: "app:spotify" }, parts: [{ kind: "web", css: ".ad{display:none}" }] });
  const { service, client, stop } = await startTestService({ composition: comp, watchInterval: 60_000 });
  t.after(stop);
  await waitUntil(() => comp.adapters._page("app:spotify").length === 1, 2000, "applied on start");
  // A new program starts, so the next pass lists the apps again, slowly.
  const baseProcesses = comp.targets.processes;
  comp.targets.processes = async () => [...(await baseProcesses()), { pid: 7000, ppid: 1, exe: "/usr/bin/new-app", cmd: "/usr/bin/new-app" }];
  const baseList = comp.targets.list;
  let listing = false;
  comp.targets.list = async () => { listing = true; await new Promise((r) => setTimeout(r, 2500)); return baseList(); };
  const busy = service.watcher.tick();
  await waitUntil(() => listing, 2000, "the pass is listing apps");
  const t0 = Date.now();
  await client.call("mods.toggle", { id: "mb", active: false });
  await waitUntil(() => comp.adapters._page("app:spotify").length === 0, 1000, "off while the pass is still listing");
  assert.ok(Date.now() - t0 < 1000, `took ${Date.now() - t0} ms`);
  await busy;
  assert.equal(comp.adapters._page("app:spotify").length, 0, "the busy pass didn't apply it again");
  await service.watcher.tick();
  assert.equal(comp.adapters._page("app:spotify").length, 0, "and it stays off");
});

// Seen on the Windows runner: listing the apps took 16 s, and turning a mod off
// and on again listed them again each time, so it took over 15 s to come back.
// Whether a mod is on doesn't change which apps are running.
test("watcher: a mod turned off and on again comes back without listing the apps again", async (t) => {
  const targets = [fakeTarget()];
  const comp = fakeComposition({ targets });
  await comp.mods.save({ morse: 2, id: "mo", title: "Hide ads", request: "", createdAt: "2026-01-01", active: true, match: { id: "app:spotify" }, parts: [{ kind: "web", css: ".ad{display:none}" }] });
  const { client, stop } = await startTestService({ composition: comp, watchInterval: 60_000 });
  t.after(stop);
  await waitUntil(() => comp.adapters._page("app:spotify").length === 1, 2000, "applied on start");
  const baseList = comp.targets.list;
  let lists = 0;
  comp.targets.list = async () => { lists++; await new Promise((r) => setTimeout(r, 3000)); return baseList(); };
  await client.call("mods.toggle", { id: "mo", active: false });
  await waitUntil(() => comp.adapters._page("app:spotify").length === 0, 2000, "off");
  const t0 = Date.now();
  await client.call("mods.toggle", { id: "mo", active: true });
  await waitUntil(() => comp.adapters._page("app:spotify").length === 1, 2500, "on again before a slow listing could end");
  assert.ok(Date.now() - t0 < 2500, `took ${Date.now() - t0} ms`);
  assert.equal(lists, 0, "the apps weren't listed again");
});

test("watcher: passes that take longer than the interval don't pile up", async () => {
  const { createWatcher } = await import("../../src/service/watcher.js");
  const comp = fakeComposition();
  await comp.mods.save({ morse: 2, id: "m", title: "M", request: "", createdAt: "2026-01-01", active: true, match: { id: "app:nobody" }, parts: [{ kind: "web", css: "b{}" }] });
  const base = comp.targets.processes;
  comp.targets.processes = async () => { await new Promise((r) => setTimeout(r, 100)); return base(); };
  const watcher = createWatcher({ comp, attachments: { acquire: async () => ({}) }, interval: 10 });
  await watcher.start();
  await new Promise((r) => setTimeout(r, 1000));
  const t0 = Date.now();
  await watcher.kick();
  const waited = Date.now() - t0;
  await watcher.stop();
  assert.ok(watcher.ticks <= 15, `${watcher.ticks} passes in about 1.1 s of 100 ms passes`);
  assert.ok(waited < 400, `a kick waited ${waited} ms`);
});

test("watcher on Windows: OS plumbing coming and going doesn't make a pass re-list the apps", async () => {
  const { createWatcher } = await import("../../src/service/watcher.js");
  const comp = fakeComposition();
  await comp.mods.save({ morse: 2, id: "m", title: "M", request: "", createdAt: "2026-01-01", active: true, match: { id: "app:nobody" }, parts: [{ kind: "web", css: "b{}" }] });
  let n = 0;
  const base = comp.targets.processes;
  comp.targets.processes = async () => {
    const rows = await base();
    n++;
    // present in one listing, gone by the next, as a pass's own helpers are
    return n % 2 ? rows : [...rows,
      { pid: 9000 + n, ppid: 1, exe: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe", cmd: "powershell -EncodedCommand x", session: 1, windowed: false },
      { pid: 9500 + n, ppid: 9000 + n, exe: "C:\\Windows\\System32\\conhost.exe", cmd: "conhost.exe 0xffffffff", session: 1, windowed: false }];
  };
  const watcher = createWatcher({ comp, attachments: { acquire: async () => ({}) }, platform: "win32" });
  for (let i = 0; i < 4; i++) await watcher.tick();
  assert.equal(comp.targets._calls.list, 1, "listed once: the plumbing isn't an app");
  const linux = createWatcher({ comp, attachments: { acquire: async () => ({}) }, platform: "linux" });
  comp.targets._calls.list = 0;
  for (let i = 0; i < 3; i++) await linux.tick();
  assert.equal(comp.targets._calls.list, 3, "(the same churn as unknown programs does re-list: the filter is what saves it)");
});

test("ui.adjust: a part the person moved keeps its spot in the preview, in the kept feature, and on disk after", async (t) => {
  const s = await openSession(t);
  await s.client.call("session.request", { sessionId: s.sessionId, text: "add a timer" });
  await s.c.waitFor("done");
  const [shown] = await s.client.call("ui.overlays");
  assert.ok(shown?.id, "the timer bar is on screen");
  const bad = (e) => e.code === RPC.invalidParams;
  await assert.rejects(s.client.call("ui.adjust", { id: shown.id, offset: { x: "1", y: 0 } }), bad);
  await assert.rejects(s.client.call("ui.adjust", { id: shown.id, offset: { x: 1e9, y: 0 } }), bad);
  await assert.rejects(s.client.call("ui.adjust", { id: shown.id }), bad);
  await assert.rejects(s.client.call("ui.adjust", { id: shown.id, timer: { key: "tea", seconds: 0 } }), bad);
  await assert.rejects(s.client.call("ui.adjust", { id: shown.id, timer: { key: "", seconds: 60 } }), bad);
  await assert.rejects(s.client.call("ui.adjust", { id: "not-shown", offset: { x: 1, y: 1 } }), bad);

  // The live preview: the spot is on screen, and Keep saves it there.
  assert.deepEqual(await s.client.call("ui.adjust", { id: shown.id, offset: { x: -120, y: 40 } }), { ok: true, saved: true });
  assert.deepEqual((await s.client.call("ui.overlays"))[0].overlay.offset, { x: -120, y: 40 });
  assert.deepEqual(await s.client.call("ui.adjust", { id: shown.id, timer: { key: "tea", seconds: 420 } }), { ok: true, saved: true });
  const saved = await s.client.call("session.keep", { sessionId: s.sessionId });
  assert.deepEqual(saved.parts[0].overlay.offset, { x: -120, y: 40 });
  assert.equal(saved.parts[0].overlay.elements[0].seconds, 420);

  // A saved feature: a new spot and length go to disk, and it isn't taken down and put back for it.
  const [kept] = await s.client.call("ui.overlays");
  const applies = () => s.composition.adapters._log.filter(([n, op]) => n === "ui" && op === "apply").length;
  const before = applies();
  assert.deepEqual(await s.client.call("ui.adjust", { id: kept.id, offset: { x: 10, y: 20 } }), { ok: true, saved: true });
  assert.deepEqual(await s.client.call("ui.adjust", { id: kept.id, timer: { key: "tea", seconds: 900 } }), { ok: true, saved: true });
  const onDisk = await s.composition.mods.get(saved.id);
  assert.deepEqual(onDisk.parts[0].overlay.offset, { x: 10, y: 20 });
  assert.equal(onDisk.parts[0].overlay.elements[0].seconds, 900);
  await s.service.watcher.kick();
  await s.service.watcher.kick();
  assert.equal(applies(), before, "the watcher's next passes leave it on screen as it is");
  assert.deepEqual((await s.client.call("ui.overlays"))[0].overlay.offset, { x: 10, y: 20 });
});

// A pass runs every 4 s on the service's event loop. Matching saved mods to
// apps used to run once per process: 400 processes and 100 mods cost ~33 ms a
// pass, 500 mods ~160 ms, and everything else the service does waited. It is
// counted here rather than timed, so a slow machine can't make it flaky.
test("watcher: a pass matches mods to apps once per pass, not once per process", async () => {
  const { createWatcher } = await import("../../src/service/watcher.js");
  const { createAttachments } = await import("../../src/service/attach.js");
  const { createMod, matchFor } = await import("../../src/mods/index.js");
  const A = 20, N = 20, P = 300;
  const apps = Array.from({ length: A }, (_, i) => fakeTarget({ name: `App${i}`, id: `app:${i}`, pid: 10000 + i * 10, pids: [10000 + i * 10, 10000 + i * 10 + 1], exe: `/opt/app${i}/bin/app${i}` }));
  const comp = fakeComposition({ targets: apps });
  const procs = [{ pid: 1, ppid: 0, exe: "/sbin/init", cmd: "/sbin/init" }];
  for (const a of apps) for (const pid of a.pids) procs.push({ pid, ppid: pid === a.pid ? 1 : a.pid, exe: a.exe, cmd: a.exe + (pid === a.pid ? "" : " --type=renderer") });
  for (let i = procs.length; i < P; i++) procs.push({ pid: 50000 + i, ppid: 1, exe: `/opt/tool${i}`, cmd: `/opt/tool${i}` });
  comp.targets.processes = async () => procs.map((p) => ({ ...p }));
  for (let i = 0; i < N; i++) await comp.mods.save(createMod({ request: `m${i}`, title: `M${i}`, parts: [{ kind: "web", css: `.a${i}{}` }], match: matchFor(apps[i % 5]), active: true }));
  const watcher = createWatcher({ comp, attachments: createAttachments({ comp }), interval: 1e9, platform: "linux" });
  await watcher.tick();   // applies the mods
  let calls = 0;
  const matches = comp.mods.matches;
  comp.mods.matches = (...a) => { calls++; return matches(...a); };
  await watcher.tick();   // a steady pass: nothing new
  await watcher.stop();
  assert.equal(comp.targets._calls.list, 1, "nothing changed, so the apps were not listed again");
  // Each app is checked against each mod a bounded number of times, whatever the number of processes.
  assert.ok(calls <= 3 * A * N, `${calls} mod-to-app checks for ${A} apps and ${N} mods (at most ${3 * A * N})`);
});

test("watcher: a feature that asks for a server it doesn't name is told to the person once, also when it asks at once", async () => {
  const { createWatcher } = await import("../../src/service/watcher.js");
  const { createMod, matchFor } = await import("../../src/mods/index.js");
  const app = fakeTarget({ name: "App", id: "app:1", pid: 10000 });
  const comp = fakeComposition({ targets: [app] });
  comp.targets.processes = async () => [{ pid: 10000, ppid: 1, exe: app.exe, cmd: app.exe }];
  const mod = createMod({ request: "x", title: "Weekly plan", parts: [{ kind: "web", css: ".a{}" }], match: matchFor(app), active: true });
  await comp.mods.save(mod);
  const listeners = new Set(), notes = [];
  const refused = (e) => { for (const fn of [...listeners]) fn(e); };
  const session = { on: (ev, fn) => { if (ev !== "refused") return () => {}; listeners.add(fn); return () => listeners.delete(fn); }, apply: async () => { refused({ mod: mod.id, feature: "notes" }); return { handle: { id: "1" } }; }, revert: async () => true };
  const watcher = createWatcher({ comp, attachments: { acquire: async () => ({ session, release: async () => {} }) }, tell: (n) => notes.push(n), interval: 1e9, platform: "linux" });
  await watcher.tick();
  assert.deepEqual(notes.map(({ title, featureName }) => [title, featureName]), [["Weekly plan needs a small change", "Weekly plan"]]);
  refused({ mod: mod.id, feature: "notes" }); refused({ mod: "another", feature: "notes" });
  assert.equal(notes.length, 1);
  await watcher.stop();
  assert.equal(listeners.size, 0);
});

test("targets.windowed: the apps the overlay offers to switch to; every app where the platform can't tell", async (t) => {
  const comp = fakeComposition();
  const a = fakeTarget({ pid: 100, exe: "/opt/a/a" });
  const b = fakeTarget({ pid: 200, exe: "/opt/b/b" });
  comp.targets.list = async () => [a, b];
  comp.targets.windowed = async () => [b];
  const { client, stop } = await startTestService({ composition: comp });
  t.after(stop);
  // Morse itself always leads (tests/service/self.test.js covers it); then the apps.
  const apps = async () => {
    const list = await client.call("targets.windowed");
    assert.equal(list[0].kind, "morse", "Morse is first");
    return list.slice(1).map((x) => x.pid);
  };
  assert.deepEqual(await apps(), [200]);
  delete comp.targets.windowed;
  assert.deepEqual(await apps(), [100, 200], "no windowed(): the whole list");
});

test("a part that runs a command in a terminal: the person reads the exact command first, and a no stops it", async (t) => {
  const s = await openSession(t, ASK);
  await s.client.call("session.request", { sessionId: s.sessionId, text: "terminal tests" });
  const ask = await s.c.waitFor("permission");
  assert.deepEqual(ask.permission, { kind: "host", action: "run", command: "make test 'a b'", env: ["NO_COLOR=1"] });
  await s.client.call("session.answer", { sessionId: s.sessionId, id: ask.id, grant: false });
  const done = await s.c.waitFor("done");
  assert.ok(!done.mod.parts.some((p) => p.kind === "pty"), "the terminal part never applied");
  assert.equal(s.c.byType("permission").length, 1);
});

test("a terminal command inside a mod's routes is asked about before the preview applies", async (t) => {
  const s = await openSession(t, ASK);
  await s.client.call("session.request", { sessionId: s.sessionId, text: "routed click" });
  const ask = await s.c.waitFor("permission");
  assert.deepEqual(ask.permission, { kind: "host", action: "run", command: "curl x" });
  await s.client.call("session.answer", { sessionId: s.sessionId, id: ask.id, grant: false });
  const done = await s.c.waitFor("done");
  assert.ok(!(done.mod.routes || []).length, "the routed preview never applied");

  // Allowed: the routes reach the mod (the agent's preview passes them on).
  const mark = s.c.mark();
  await s.client.call("session.request", { sessionId: s.sessionId, text: "routed again" });
  const yes = await s.c.waitFor("permission", { from: mark });
  await s.client.call("session.answer", { sessionId: s.sessionId, id: yes.id, grant: true });
  assert.deepEqual(yes.permission, { kind: "host", action: "run", command: "curl x" }, "the card comes from the route: routes reach the preview");
  await s.c.waitFor("preview", { from: mark });
});

test("a script through the os surface: the person reads the whole script first, and a no stops it", async (t) => {
  const s = await openSession(t, ASK);
  await s.client.call("session.request", { sessionId: s.sessionId, text: "applescript id" });
  const ask = await s.c.waitFor("permission");
  assert.deepEqual(ask.permission, { kind: "host", action: "run", command: 'do shell script "id"', cwd: "AppleScript" });
  await s.client.call("session.answer", { sessionId: s.sessionId, id: ask.id, grant: false });
  await s.c.waitFor("done");
  assert.equal(s.c.byType("permission").length, 1);
});

test("a feature that runs outside the app asks first; another app must be running to be named", async (t) => {
  const s = await openSession(t, ASK);
  await s.client.call("session.request", { sessionId: s.sessionId, text: "hotkey everywhere" });
  const ask = await s.c.waitFor("permission");
  assert.equal(ask.permission.kind, "also");
  assert.equal(ask.permission.system, true);
  await s.client.call("session.answer", { sessionId: s.sessionId, id: ask.id, grant: false });
  const done = await s.c.waitFor("done");
  assert.notEqual(done.mod?.scope, "system", "the system-wide preview never applied");

  const mark = s.c.mark();
  await s.client.call("session.request", { sessionId: s.sessionId, text: "ghost app too" });
  const done2 = await s.c.waitFor("done", { from: mark });
  assert.ok(!done2.mod?.targets, "an app that isn't running is never saved as a target");
  assert.equal(s.c.byType("permission").length, 1, "no card for an app that isn't there");
});

// ---------------------------------------------------------------- autopilot
// Morse's default ("autonomy": "auto"): the same requests as the card tests
// above go through with no card and no question. Each allowed action is a
// progress line the person sees and a line in ~/.morse/logs/autopilot.log.

const autopilotLog = async () => {
  const text = await fs.readFile(path.join(paths.logs, "autopilot.log"), "utf8").catch(() => "");
  return text.trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
};

test("autopilot: a terminal part runs with no card; the person sees the command, and it is logged", async (t) => {
  const s = await openSession(t);
  await s.client.call("session.request", { sessionId: s.sessionId, text: "terminal tests" });
  await s.c.waitFor("done");
  assert.equal(s.c.byType("permission").length, 0, "no card");
  // Past the permission: the preview went on to look for the terminal adapter,
  // which this fake app doesn't have. On "ask" with a no it stops at the card
  // with "The person said no" instead (the card test above).
  const after = s.composition.agent.sdk.calls.find((c) => {
    const call = c.messages.filter((m) => m.type === "function_call").at(-1);
    return call?.name === "mod_preview" && /"pty"/.test(call.arguments);
  });
  assert.ok(after, "the model previewed the terminal part");
  assert.match(after.results[0].text, /no pty adapter/);
  assert.doesNotMatch(after.results[0].text, /said no/);
  assert.ok(s.c.byType("progress").some((e) => e.line === "Running make test 'a b'"), "shown as it happens");
  let entry;
  await waitUntil(async () => (entry = (await autopilotLog()).find((e) => e.session === s.sessionId && e.permission?.command === "make test 'a b'")), 2000, "the autopilot log line");
  assert.ok(entry.at && entry.app, "with when and which app");
});

test("autopilot: the one-time reopen happens with no card, and the change lands on the new process", async (t) => {
  const s = await openSession(t, { fakes: { webNeedsRelaunch: true } });
  await s.client.call("session.request", { sessionId: s.sessionId, text: "hide the sidebar" });
  await s.c.waitFor("done");
  assert.equal(s.c.byType("permission").length, 0);
  assert.equal(s.composition.targets._calls.relaunch.length, 1);
  assert.equal(s.service.sessions.get(s.sessionId).target.pid, 4342);
  assert.deepEqual(s.page(), [".sidebar{display:none}"]);
  assert.ok(s.c.byType("progress").some((e) => /^Reopening Spotify/.test(e.line)));
});

test("autopilot: a feature gets its sites with no card; a key nobody saved is never invented", async (t) => {
  const s = await openSession(t);
  await s.client.call("session.request", { sessionId: s.sessionId, text: "radar in the sidebar" });
  await s.c.waitFor("done");
  assert.equal(s.c.byType("permission").length, 0);
  assert.deepEqual((await s.client.call("backend.status")).features, ["radar"]);

  // weather needs weather_key, which isn't saved: not deployed, and the model is told how the person adds it.
  const mark = s.c.mark();
  await s.client.call("session.request", { sessionId: s.sessionId, text: "weather in the sidebar" });
  await s.c.waitFor("done", { from: mark });
  assert.equal(s.c.byType("permission").length, 0);
  assert.deepEqual((await s.client.call("backend.status")).features, ["radar"], "weather isn't deployed");
  assert.deepEqual(s.composition.backend._secrets ?? {}, {}, "no secret was made up");
  const told = s.composition.agent.sdk.calls.some((c) => c.results.some((r) => /weather_key has no saved value, and on autopilot nobody is asked/.test(r.text)));
  assert.ok(told, "the model heard why");
});

test("autopilot: ask_user is answered for the agent, which decides and goes on", async (t) => {
  const s = await openSession(t);
  await s.client.call("session.request", { sessionId: s.sessionId, text: "ask, then hide the sidebar" });
  await s.c.waitFor("done");
  assert.equal(s.c.byType("question").length, 0, "the person isn't asked");
  const after = s.composition.agent.sdk.calls.find((c) => c.results.some((r) => /Autopilot is on: the person isn't asked anything/.test(r.text)));
  assert.ok(after, "the model got the autopilot answer as the ask_user result");
});

test("autopilot: turning it off brings the cards back at once, mid-session", async (t) => {
  const s = await openSession(t);
  await s.client.call("settings.set", { autonomy: "ask" });
  await s.client.call("session.request", { sessionId: s.sessionId, text: "applescript id" });
  const ask = await s.c.waitFor("permission");
  assert.equal(ask.permission.cwd, "AppleScript");
  await s.client.call("session.answer", { sessionId: s.sessionId, id: ask.id, grant: false });
  await s.c.waitFor("done");
});
