// The self adapter (src/adapters/self): what a change to Morse may add, what
// Morse shows of it, and the one way a page it added can reach the network.
import test from "node:test";
import assert from "node:assert/strict";

import * as selfAdapter from "../../src/adapters/self/index.js";
import { attach, bindSurface, callPanel, createSelfSurface, LIMITS, probe, selfModErrors, SHOWN, validateSelfPart } from "../../src/adapters/self/index.js";
import { selfTarget } from "../../src/targets/self.js";
import * as adapters from "../../src/adapters/index.js";

const MOD = { id: "mod-a", title: "Mine", features: ["notes"] };
const style = (css, page) => ({ kind: "self", surface: "style", css, ...(page && { page }) });
const panel = (key, extra = {}) => ({ kind: "self", surface: "panel", key, title: "Notes", html: "<p>hi</p>", ...extra });
const command = (key, label = "Summarize", request = "summarize this page") => ({ kind: "self", surface: "command", key, label, request });

test("the registry has the self adapter, outside the web/native/ui preference order", async () => {
  assert.equal(adapters.adapters.self, selfAdapter);
  assert.equal(adapters.adapters.self.name, "self");
  assert.ok(!adapters.ORDER.includes("self"));
  // Morse itself, through the usual probe: web and native refuse it, and neither asks to reopen it.
  const report = await adapters.adaptersFor(selfTarget());
  for (const r of report.filter((x) => x.name !== "ui")) {
    assert.equal(r.ok, false, r.name);
    assert.ok(!r.needsRelaunch && !r.needsShadowRelaunch, r.name);
  }
});

test("validateSelfPart: each surface takes its own keys, sizes and shapes", () => {
  const ok = (p) => assert.equal(validateSelfPart(p).ok, true, JSON.stringify(validateSelfPart(p).errors));
  const bad = (p, re) => { const v = validateSelfPart(p); assert.equal(v.ok, false); assert.match(v.errors.join("; "), re); };
  ok(style("body{color:red}"));
  ok(style("x{}", "overlay")); ok(style("x{}", "window")); ok(style("x{}", "all"));
  ok(panel("notes"));
  ok(panel("only-js", { html: undefined, js: "1" }));
  ok(command("sum"));
  ok({ kind: "self", surface: "tray", key: "t", label: "Open notes", panel: "notes" });
  ok({ kind: "self", surface: "tray", key: "t", label: "Ask", request: "do it" });

  bad(null, /object/);
  bad({ kind: "self", surface: "binary" }, /surface must be one of/);
  bad(style(""), /needs css/);
  bad(style("   "), /needs css/);
  bad(style("x{}", "keys"), /page must be one of/);
  bad({ ...style("x{}"), js: "alert(1)" }, /doesn't take "js"/);
  bad(style("a".repeat(LIMITS.css + 1)), /over/);
  bad(panel("Bad Key"), /needs a key/);
  bad(panel("-x"), /needs a key/);
  bad(panel("a".repeat(33)), /needs a key/);
  bad(panel("p", { title: "" }), /needs title/);
  bad(panel("p", { title: "t".repeat(LIMITS.title + 1) }), /over/);
  bad(panel("p", { html: undefined }), /needs html or js/);
  bad(panel("p", { js: 5 }), /must be a string/);
  bad(panel("p", { html: "x".repeat(LIMITS.html + 1) }), /over/);
  bad(panel("p", { url: "https://x" }), /doesn't take "url"/);
  bad(command("c", ""), /needs label/);
  bad(command("c", "ok", ""), /needs request/);
  bad(command("c", "l".repeat(LIMITS.label + 1)), /over/);
  bad({ kind: "self", surface: "tray", key: "t", label: "x" }, /request or panel/);
  bad({ kind: "self", surface: "tray", key: "t", label: "x", request: "a", panel: "p" }, /request or panel/);
  bad({ kind: "self", surface: "tray", key: "t", label: "x", panel: "../keys" }, /panel must be the key/);
});

test("selfModErrors: keys are unique per surface, and a tray item's panel is in the same mod", () => {
  assert.deepEqual(selfModErrors([panel("a"), command("a")]), []);
  assert.match(selfModErrors([panel("a"), panel("a")]).join(), /two panel self parts have the key "a"/);
  assert.match(selfModErrors([{ kind: "self", surface: "tray", key: "t", label: "x", panel: "gone" }]).join(), /doesn't have/);
  assert.deepEqual(selfModErrors([panel("p"), { kind: "self", surface: "tray", key: "t", label: "x", panel: "p" }]), []);
  assert.deepEqual(selfModErrors(), []);
});

test("the surface: what every applied part adds, by page, deduped to the newest, in order", () => {
  const s = createSelfSurface();
  const seen = [];
  const off = s.on(() => seen.push(s.state().version));
  const a = s.add(style(".a{}", "overlay"), MOD);
  s.add(style(".w{}", "window"), MOD);
  s.add(style(".all{}"), { id: "mod-b" });
  s.add(panel("notes", { css: "p{}", js: "1" }), MOD);
  s.add(command("sum"), MOD);
  s.add({ kind: "self", surface: "tray", key: "t", label: "Open\nnotes", panel: "notes" }, MOD);
  s.add({ kind: "self", surface: "tray", key: "r", label: "Run", request: "go" }, MOD);
  const st = s.state();
  assert.equal(st.styles.overlay, "/* mod-a */\n.a{}\n/* mod-b */\n.all{}\n");
  assert.equal(st.styles.window, "/* mod-a */\n.w{}\n/* mod-b */\n.all{}\n");
  assert.deepEqual(st.panels, [{ id: "mod-a:notes", modId: "mod-a", title: "Notes", html: "<p>hi</p>", css: "p{}", js: "1" }]);
  assert.deepEqual(st.commands, [{ id: "mod-a:sum", modId: "mod-a", label: "Summarize", request: "summarize this page" }]);
  assert.deepEqual(st.tray, [
    { id: "mod-a:t", modId: "mod-a", label: "Open notes", panel: "mod-a:notes" },
    { id: "mod-a:r", modId: "mod-a", label: "Run", request: "go" },
  ]);
  assert.equal(seen.length, 7);
  // The same mod's panel applied again (its preview, then its saved copy): shown once, the newest.
  const b = s.add(panel("notes", { title: "Notes 2" }), MOD);
  assert.deepEqual(s.state().panels.map((p) => p.title), ["Notes 2"]);
  s.remove(b);
  assert.deepEqual(s.state().panels.map((p) => p.title), ["Notes"]);
  s.remove(a);
  assert.ok(!s.state().styles.overlay.includes(".a{}"));
  s.remove("nope"); // unknown handles change nothing
  assert.equal(seen.length, 10);
  off();
  s.add(command("x"), MOD);
  assert.equal(seen.length, 10, "off() stops the listener");
});

test("the surface refuses bad parts and parts without a mod, and caps what it shows", () => {
  const s = createSelfSurface();
  assert.throws(() => s.add(style(""), MOD), /invalid self part/);
  assert.throws(() => s.add(style("x{}"), {}), /part of a mod/);
  assert.throws(() => s.add(style("x{}")), /part of a mod/);
  for (let i = 0; i < SHOWN.commands + 3; i++) s.add(command(`c${i}`), { id: `m${i}` });
  for (let i = 0; i < SHOWN.panels + 3; i++) s.add(panel(`p${i}`), { id: `m${i}` });
  for (let i = 0; i < SHOWN.tray + 3; i++) s.add({ kind: "self", surface: "tray", key: `t${i}`, label: "x", request: "y" }, { id: `m${i}` });
  const st = s.state();
  assert.equal(st.commands.length, SHOWN.commands);
  assert.equal(st.panels.length, SHOWN.panels);
  assert.equal(st.tray.length, SHOWN.tray);
  // A feature name that isn't one is dropped from the mod's list.
  s.add(panel("f"), { id: "mf", features: ["ok", "../keys", "", 5, "ok"] });
  assert.deepEqual(s.panel("mf:f").features, ["ok"]);
});

test("probe and attach: only Morse itself", async () => {
  const me = selfTarget();
  assert.equal((await probe(me)).ok, true);
  const other = { id: "app:slack", kind: "electron", name: "Slack", pid: 1 };
  assert.equal((await probe(other)).ok, false);
  await assert.rejects(() => attach(other), /isn't Morse/);
  // An app that calls itself morse isn't Morse.
  assert.equal((await probe({ id: "morse", kind: "electron" })).ok, false);
});

test("a session adds to its surface, reverts what it added, and detach takes the rest", async () => {
  const s = createSelfSurface();
  const adapter = bindSurface(s);
  const sess = await adapter.attach(selfTarget());
  const events = [];
  sess.on("detached", (e) => events.push(e));
  const { handle: h1 } = await sess.apply(style(".x{}"), { mod: MOD });
  await sess.apply(command("c"), { mod: MOD });
  assert.equal(s.size, 2);
  const css = s.state().styles.overlay.length;
  assert.ok(css > 0);
  assert.deepEqual(await sess.inspect({ what: "state" }), {
    styles: { overlay: css, window: css }, panels: [], commands: [{ id: "mod-a:c", label: "Summarize" }], tray: [],
  });
  assert.deepEqual(await sess.inspect(), await sess.inspect({ what: "state" }));
  await assert.rejects(() => sess.inspect({ what: "dom" }), /can't inspect/);
  await sess.revert(h1);
  await sess.revert(h1); // twice is fine
  await sess.revert("not-mine");
  assert.equal(s.size, 1);
  // Another session's handle isn't this one's to remove.
  const other = await adapter.attach(selfTarget());
  const { handle: theirs } = await other.apply(command("o"), { mod: { id: "mod-b" } });
  await sess.revert(theirs);
  assert.equal(s.size, 2);
  await sess.detach();
  await sess.detach();
  assert.equal(s.size, 1);
  assert.deepEqual(events, [{ reason: "detached" }]);
  await assert.rejects(() => sess.apply(command("z"), { mod: MOD }), /detached/);
  await other.detach();
  assert.equal(s.size, 0);
});

test("callPanel: only its own mod's features, through backend.call, with safe methods and headers", async () => {
  const s = createSelfSurface();
  s.add(panel("notes"), MOD);
  s.add(panel("theirs"), { id: "mod-b", features: ["secrets-feature"] });
  const calls = [];
  const backend = { call: async (feature, path, init) => { calls.push({ feature, path, init }); return { status: 200, body: { ok: 1 } }; } };
  const r = await callPanel(s, "mod-a:notes", { op: "backend", feature: "notes", path: "/list", method: "post", body: { a: 1 },
    headers: { authorization: "Bearer x", cookie: "c", "content-type": "application/json", "x-ok": "1", "x-long": "v".repeat(2000) } }, { backend });
  assert.deepEqual(r, { status: 200, body: { ok: 1 } });
  assert.deepEqual(calls[0], { feature: "notes", path: "/list", init: { method: "POST", headers: { "content-type": "application/json", "x-ok": "1" }, body: { a: 1 } } });
  // GET drops the body; the method defaults by body.
  await callPanel(s, "mod-a:notes", { op: "backend", feature: "notes", path: "/", body: "x", method: "GET" }, { backend });
  assert.equal("body" in calls[1].init, false);
  await callPanel(s, "mod-a:notes", { op: "backend", feature: "notes", body: "x" }, { backend });
  assert.equal(calls[2].init.method, "POST");
  assert.equal(calls[2].path, "/");

  // Another mod's feature, from this page: refused, even though it exists.
  await assert.rejects(() => callPanel(s, "mod-a:notes", { op: "backend", feature: "secrets-feature" }, { backend }), /isn't part of this page's change/);
  await assert.rejects(() => callPanel(s, "mod-a:notes", { op: "ui.act" }, { backend }), /can't do "ui.act"/);
  await assert.rejects(() => callPanel(s, "mod-a:notes", { op: "backend", feature: "notes", method: "TRACE" }, { backend }), /can't send TRACE/);
  await assert.rejects(() => callPanel(s, "mod-a:notes", { op: "backend", feature: "notes", method: "CONNECT" }, { backend }), /can't send/);
  await assert.rejects(() => callPanel(s, "mod-a:gone", { op: "backend", feature: "notes" }, { backend }), (e) => e.code === "gone");
  await assert.rejects(() => callPanel(s, "mod-a:notes", { op: "backend", feature: "notes" }, {}), /isn't available/);
  assert.equal(calls.length, 3);
});

// Accessibility never reads, presses or captures Morse's own windows: a change
// that could press "Allow" itself would take the person's say away.
test("ax: Morse's own windows are never read, pressed, clicked or captured; overlays may still find them", async () => {
  const ax = await import("../../src/adapters/ui/ax.js");
  const ran = [];
  const run = async (file, args) => { ran.push([file, ...(args || [])].join(" ")); return JSON.stringify({ x: 0, y: 0, w: 10, h: 10 }); };
  const me = selfTarget();
  const hostProcess = { id: "app:node", kind: "node", name: "node", pid: process.pid, platform: "darwin" };
  for (const t of [me, hostProcess, { id: "x", name: "x", pid: 99999, pids: [99999, process.pid], platform: "darwin" }]) {
    assert.equal(ax.ownWindows(t), true, JSON.stringify(t));
    for (const r of [
      await ax.readTree(t, { platform: "darwin", run }),
      await ax.performAction(t, { kind: "press", path: [0] }, { platform: "darwin", run }),
      await ax.clickAtPosition(t, { x: 1, y: 1 }, { platform: "darwin", run }),
      await ax.captureWindow(t, { platform: "darwin", run }),
    ]) {
      assert.equal(r.ok, false);
      assert.match(r.reason, /doesn't read or press its own windows/);
    }
  }
  assert.deepEqual(ran, [], "nothing reached the OS");
  // Another app: the guard isn't in the way.
  const other = { id: "app:notes", name: "Notes", pid: 99998, platform: "darwin" };
  assert.equal(ax.ownWindows(other), false);
  assert.equal(ax.ownWindows(null), false);
  await ax.readTree(other, { platform: "darwin", run });
  assert.ok(ran.length > 0);
});
