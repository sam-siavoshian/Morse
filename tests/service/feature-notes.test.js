// Notifications from features reach the person: the service reads the Morse
// Backend's feed and hands each one to the Morse app, or, with no app open,
// to the system itself. The real backend server, the real watcher.

import "../helpers/home.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createFeatureNotes } from "../../src/service/feature-notes.js";
import { osNotifyCommand, osNotify } from "../../src/service/os-notify.js";
import { startServer, bundle, route, until } from "../backend/helpers.js";

const HANDLER = `export async function ping(req, res, ctx) { const b = req.json(); await ctx.notify(b.title, b.body); res.json({ ok: true }); }`;

// The manager's notifications(), against a server started here.
const feedOf = (S) => async ({ since, wait, signal }) => {
  const r = await S.call(`/notifications?since=${since}&wait=${wait}`, { signal });
  const out = await r.json();
  return { next: out.next, notes: out.events.map((e) => ({ seq: e.seq, feature: e.channel, at: e.at, ...e.data })) };
};

test("the watcher: to the app while one listens, else to the system; one each, in order", async () => {
  const S = await startServer();
  const toApp = [], toSystem = [];
  let appOpen = true;
  const notes = createFeatureNotes({
    backend: { notifications: feedOf(S), features: async () => [{ id: "prices", name: "Price watch" }] },
    emit: (n) => { if (!appOpen) return false; toApp.push(n); return true; },
    show: async (n) => { toSystem.push(n); },
    waitMs: 2000,
  });
  try {
    assert.equal((await S.deploy("prices", bundle("prices", { routes: [route("POST", "/ping", "ping")], permissions: { capabilities: ["notify"] } }, HANDLER))).ok, true);
    // One sent before the watcher started isn't shown late.
    await S.call("/f/prices/ping", { method: "POST", body: JSON.stringify({ title: "old" }) });
    notes.start();
    await new Promise((r) => setTimeout(r, 150));
    await S.call("/f/prices/ping", { method: "POST", body: JSON.stringify({ title: "The price dropped", body: "$40" }) });
    await until(() => toApp.length === 1);
    assert.deepEqual({ ...toApp[0], at: 0 }, { feature: "prices", featureName: "Price watch", title: "The price dropped", body: "$40", at: 0 });

    appOpen = false;
    await S.call("/f/prices/ping", { method: "POST", body: JSON.stringify({ title: "Build failed" }) });
    await S.call("/f/prices/ping", { method: "POST", body: JSON.stringify({ title: "Build fixed" }) });
    await until(() => toSystem.length === 2);
    assert.deepEqual(toSystem.map((n) => n.title), ["Build failed", "Build fixed"]);
    assert.equal(toApp.length, 1);
    assert.ok(![...toApp, ...toSystem].some((n) => n.title === "old"));
  } finally { await notes.stop(); await S.app.close(); }
});

test("the watcher: no server yet, then one: it waits and picks up", async () => {
  let up = false, calls = 0;
  const got = [];
  const notes = createFeatureNotes({
    backend: { async notifications() { calls++; if (!up) return null; up = false; return { next: 1, notes: [{ seq: 1, feature: "f", title: "Hi" }] }; } },
    emit: (n) => { got.push(n); return true },
    retryMinMs: 10, retryMaxMs: 40,
  });
  notes.start();
  await until(() => calls >= 3);
  up = true;
  await until(() => got.length === 1);
  await notes.stop();
  assert.equal(got[0].title, "Hi");
  assert.equal(notes.since, 1);
});

test("os-notify: the words go as arguments or environment variables, never into a script", () => {
  const evil = { title: `Done"; do shell script "rm -rf ~"`, body: "$(whoami) `id`", featureName: "Builds" };
  const mac = osNotifyCommand(evil, "darwin");
  assert.equal(mac.file, "osascript");
  assert.deepEqual(mac.args.slice(-2), [`${evil.title} · Builds`, evil.body]);
  assert.ok(mac.args.slice(0, -2).every((a) => !a.includes("rm -rf") && !a.includes("whoami")));
  const lin = osNotifyCommand(evil, "linux");
  assert.deepEqual(lin, { file: "notify-send", args: ["--app-name=Morse", "--", `${evil.title} · Builds`, evil.body] });
  const win = osNotifyCommand(evil, "win32");
  assert.equal(win.file, "powershell.exe");
  assert.ok(win.args.every((a) => !a.includes("rm -rf") && !a.includes("whoami")));
  assert.deepEqual(win.env, { MORSE_NOTE_TITLE: `${evil.title} · Builds`, MORSE_NOTE_BODY: evil.body });
  assert.equal(osNotifyCommand(evil, "aix"), null);
  // The feature's name isn't repeated when it is the title.
  assert.equal(osNotifyCommand({ title: "Builds", featureName: "Builds" }, "linux").args[2], "Builds");
});

test("os-notify runs the command it built", async () => {
  const ran = [];
  const run = (file, args, opts, cb) => { ran.push({ file, args, env: opts.env }); cb(null); };
  assert.equal(await osNotify({ title: "Hi", body: "there" }, { platform: "linux", run }), true);
  assert.deepEqual(ran[0].args.slice(-2), ["Hi", "there"]);
  await osNotify({ title: "Hi" }, { platform: "win32", run });
  assert.equal(ran[1].env.MORSE_NOTE_TITLE, "Hi");
  await assert.rejects(osNotify({ title: "Hi" }, { platform: "aix", run }), /no system notifications/);
});
