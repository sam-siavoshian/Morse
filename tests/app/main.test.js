// app/main.js end to end on the host protocol: the real shell (main.js, its
// IPC checks, the parts layer, the tray) against the in-process fake host
// (app/host/dev/fake-host.js) and the in-process fake service (MORSE_FAKE=1:
// the real service on the test composition, tests/service/fakes.js). What a
// person does arrives as the host's events; what they'd see is the requests
// the shell makes of the host.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { useTransport } from "../../app/host/electron.js";
import { createFakeHost } from "../../app/host/dev/fake-host.js";

const HOME = mkdtempSync(path.join(os.tmpdir(), "mm-"));
process.env.MORSE_HOME = HOME;
process.env.MORSE_FAKE = "1";
process.env.MORSE_TELEMETRY = "0";
// The fake service's ui adapter says macOS hasn't given Morse Accessibility
// (tests/service/fakes.js): a tea timer asks for it. The fake host answers.
process.env.MORSE_FAKE_AX = "off";
delete process.env.MORSE_UPDATE_URL;

// Started with the computer (--login): Morse stays out of sight until the shortcut.
// Linux gives an app's window in the screen's own pixels, a Mac in points: at 1x they are the same.
const display = { id: 1, bounds: { x: 0, y: 0, width: 1440, height: 900 }, workArea: { x: 0, y: 25, width: 1440, height: 875 }, scaleFactor: process.platform === "linux" ? 1 : 2, primary: true };
const host = createFakeHost({ displays: [display], hello: { userData: path.join(HOME, "profile"), argv: ["Morse", "--login"] } });
useTransport(host.transport);

const sentTo = (id, channel) => (host.windows.get(id)?.sent || []).filter((m) => m.channel === channel).map((m) => m.payload);
const until = async (fn, what, ms = 8000) => {
  const end = Date.now() + ms;
  for (;;) { const v = fn(); if (v) return v; if (Date.now() > end) throw new Error(`timed out waiting for ${what}`); await new Promise((r) => setTimeout(r, 10)); }
};
const menuItem = (items, label) => {
  for (const i of items) { if (i.label === label) return i; const sub = i.submenu && menuItem(i.submenu, label); if (sub) return sub; }
  return null;
};

let overlay, accelerator, parts, settings;

test("startup: hello, the menu bar icon and its short menu, the shortcut, the overlay made hidden; quiet at login", async () => {
  await import("../../app/main.js");
  await host.waitFor("host.hello", undefined, { past: true });
  const tray = (await host.waitFor("tray.create", undefined, { past: true })).p;
  assert.equal(tray.tooltip, "Morse");
  assert.equal(tray.width * tray.height * 4, Buffer.from(tray.rgba, "base64").length);
  assert.equal(tray.template, process.platform === "darwin");
  accelerator = (await host.waitFor("shortcut.register", undefined, { past: true })).p.accelerator;
  assert.ok(accelerator);
  const made = (await host.waitFor("win.create", (p) => p.page === "overlay", { past: true })).p;
  overlay = made.id;
  assert.equal(made.show, false);
  assert.equal(made.transparent, true);
  assert.equal(made.alwaysOnTop, "screen-saver");
  assert.equal(made.allWorkspaces, true);
  // Its menu (a right-click; any click on Linux): Settings and Quit, nothing
  // else. A click on the icon opens Morse itself (below).
  const menu = await until(() => host.callsOf("tray.setMenu").at(-1)?.items, "the menu bar icon's menu");
  assert.deepEqual(menu.filter((i) => i.type !== "separator").map((i) => i.label),
    [...(process.platform === "linux" ? ["Open Morse"] : []), "Settings…", "Quit Morse"]);
  assert.equal(host.callsOf("tray.setMenu").length, 1, "set once: nothing in it changes");
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(host.windows.get(overlay).visible, false, "started at login: nothing shown");
  assert.equal(sentTo(overlay, "morse:open").length, 0);
});

test("the shortcut opens the overlay over the app in front: placed, shown without taking focus, then focused, with the session", async () => {
  const from = host.calls.length;
  host.emit("shortcut", { accelerator });
  const open = await until(() => sentTo(overlay, "morse:open").find((o) => o.sessionId), "morse:open with a session");
  assert.equal(open.target.name, "Spotify");
  const mine = host.calls.slice(from).filter((c) => c.p?.id === overlay).map((c) => c.m);
  assert.deepEqual(mine.filter((m) => ["win.setBounds", "win.showInactive", "win.focus"].includes(m)).slice(0, 4), ["win.setBounds", "win.showInactive", "win.setBounds", "win.focus"],
    "at once on the screen the person is on, inactive; then over the app's window, focused");
  assert.ok(mine.indexOf("win.state") < mine.indexOf("win.showInactive"), "the shortcut asked the host whether the overlay was showing");
  assert.ok(host.calls.slice(from).some((c) => c.m === "screen.cursor"), "where the pointer is, from the host");
  // Placed over the fake app's window (1200×800 at 100,80): bottom centre.
  assert.deepEqual(host.windows.get(overlay).bounds, { x: 320, y: 216, width: 760, height: 640 });
  assert.deepEqual(host.windows.get(overlay).mouse, process.platform === "linux" ? { ignore: false, forward: false } : { ignore: true, forward: true }, "clicks pass through, except on Linux (setClickThrough)");
  assert.ok(sentTo(overlay, "morse:mods").length >= 1);
});

test("a page's submit runs the request; its preview draws a part in a parts window of its own", async () => {
  host.ipc(overlay, "morse:submit", { text: "add a tea timer" });
  await until(() => sentTo(overlay, "session.event").some((e) => e.event?.type === "preview"), "the preview");
  const made = await host.waitFor("win.create", (p) => p.page === "parts", { past: true });
  parts = made.p.id;
  assert.equal(made.p.focusable, false, "a parts window never takes the keyboard");
  const drawn = await until(() => sentTo(parts, "morse:parts")[0], "the parts sent once its page loaded");
  assert.equal(drawn.parts.length, 1);
  assert.equal(host.windows.get(parts).visible, true);
});

test("pages are told apart by the window the host says they're in: the parts window can't reach settings or the service", async () => {
  assert.deepEqual(await host.invoke(parts, "keys:list"), { reqId: 1, ok: false, error: "blocked" });
  assert.deepEqual(await host.invoke(parts, "settings:set", { model: "x" }), { reqId: 2, ok: false, error: "blocked" });
  assert.deepEqual(await host.invoke(overlay, "keys:list"), { reqId: 3, ok: false, error: "blocked" }, "the overlay doesn't get the Keys page's channels either");
  assert.deepEqual(await host.invoke(424242, "keys:list"), { reqId: 4, ok: false, error: "blocked" }, "a window the shell never made");
  // The overlay's own invoke answers it.
  const apps = await host.invoke(overlay, "morse:apps");
  assert.equal(apps.ok, true);
  assert.ok(apps.value.apps.some((a) => a.name === "Slack"));
  // A parts window's bridge call is checked against the parts it draws.
  assert.deepEqual((await host.invoke(parts, "parts:bridge", { id: "not-mine", req: {} })).value, { ok: false, error: "overlay not owned by this window" });
  assert.deepEqual((await host.invoke(overlay, "parts:bridge", { id: "x" })).value, { ok: false, error: "blocked" });
  // Sends from the wrong window go nowhere: the parts window can't close the overlay.
  host.ipc(parts, "morse:close");
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(host.windows.get(overlay).visible, true);
});

// What the service has open, asked on a connection of the test's own.
async function sessionsOpen() {
  const { createClient } = await import("../../src/service/client.js");
  const c = createClient();
  try { return await c.call("session.list"); } finally { c.close(); }
}
const lastOpen = () => sentTo(overlay, "morse:open").at(-1);

test("the app list is kept ready: the dropdown gets it at once, then reads it again", async () => {
  const ready = await host.invoke(overlay, "morse:apps", { cached: true });
  assert.equal(ready.ok, true);
  assert.equal(ready.value.fresh, false, "read ahead of time (at connect, and after the overlay opened)");
  assert.ok(ready.value.apps.some((a) => a.name === "Slack"));
  assert.ok(ready.value.sessions.some((x) => x.current), "its sessions are read now, never kept");
  const fresh = await host.invoke(overlay, "morse:apps");
  assert.equal(fresh.value.fresh, true);
  assert.deepEqual(fresh.value.apps.map((a) => a.name), ready.value.apps.map((a) => a.name));
  // Two asks at once read the apps once, and both get them.
  const [a, b] = await Promise.all([host.invoke(overlay, "morse:apps"), host.invoke(overlay, "morse:apps")]);
  assert.deepEqual(a.value.apps, b.value.apps);
});

test("Show me: the overlay goes small into the corner, the app comes to the front, the change is pointed at", async () => {
  const full = { ...host.windows.get(overlay).bounds };
  const shown = sentTo(overlay, "morse:shown").length;
  const activated = host.callsOf("app.activate").length;
  host.ipc(overlay, "morse:show");
  await until(() => sentTo(overlay, "morse:mini").at(-1)?.on === true, "the overlay out of the way");
  const [asked] = await until(() => host.callsOf("app.activate").slice(activated).length && host.callsOf("app.activate").slice(activated), "the app brought to the front");
  assert.equal(asked.pid, lastOpen().target.pid);
  const r = await until(() => sentTo(overlay, "morse:shown")[shown], "what Show me did");
  assert.deepEqual(r, { found: true, modId: null, say: null }, "the tea timer Morse draws pulses");
  assert.equal(sentTo(overlay, "morse:mini").at(-1).on, true, "found: the overlay stays out of the way");
  host.ipc(overlay, "morse:minimize", { on: false });
  await until(() => host.windows.get(overlay).bounds.width === full.width, "back");

  // Nothing on screen to point at (a change not running): the overlay comes back and says so.
  host.ipc(overlay, "morse:show", { modId: "mod_nope" });
  const miss = await until(() => sentTo(overlay, "morse:shown")[shown + 1], "what Show me did");
  assert.deepEqual(miss, { found: false, modId: "mod_nope", say: null });
  assert.equal(sentTo(overlay, "morse:mini").at(-1).on, false);
  assert.deepEqual(host.windows.get(overlay).bounds, full, "where it was");
  // A modId that isn't one: the preview instead, never a lookup by a bad id.
  host.ipc(overlay, "morse:show", { modId: "x".repeat(65) });
  assert.equal((await until(() => sentTo(overlay, "morse:shown")[shown + 2], "Show me")).modId, null);
  host.ipc(overlay, "morse:minimize", { on: false });
  await until(() => host.windows.get(overlay).bounds.width === full.width, "back");
});

test("Close puts the overlay away and Morse keeps the session; the shortcut over the same app brings it back as it was", async () => {
  const shown = lastOpen();
  host.ipc(overlay, "morse:close");
  await until(() => host.windows.get(overlay).visible === false, "the overlay put away");
  const [open] = await sessionsOpen();
  assert.equal(open?.id, shown.sessionId, "the session is still open");
  assert.equal(open.hasPreview, true, "and the change waiting to be kept is still on the app");
  const opens = sentTo(overlay, "morse:open").length;
  host.emit("shortcut", { accelerator });
  const back = await until(() => sentTo(overlay, "morse:open").slice(opens).find((o) => o.sessionId), "morse:open again");
  assert.equal(back.sessionId, shown.sessionId, "the same session");
  assert.equal(back.view.request, "add a tea timer");
  assert.ok(back.view.events.some((e) => e.type === "preview"), "with what the overlay needs to draw the change to keep");
  assert.equal((await sessionsOpen()).length, 1, "not a second one");
});

test("Minimize: a small bar in the corner of the screen, and back where it was; the shortcut brings it back too", async () => {
  const full = { ...host.windows.get(overlay).bounds };
  host.ipc(overlay, "morse:minimize", { on: true });
  await until(() => sentTo(overlay, "morse:mini").at(-1)?.on === true, "morse:mini on");
  // The fake display's work area is 1440×875 at (0, 25): bottom right, 24 in from each edge.
  await until(() => host.windows.get(overlay).bounds.width === 360, "the small bar's width");
  assert.deepEqual(host.windows.get(overlay).bounds, { x: 1056, y: 804, width: 360, height: 72 });
  host.ipc(overlay, "morse:size", { height: 52 });
  await until(() => host.windows.get(overlay).bounds.height === 52, "the bar's own height, smaller than the overlay ever is");
  assert.equal(host.windows.get(overlay).bounds.y, 824, "keeping its bottom edge");
  host.ipc(overlay, "morse:minimize", { on: false });
  await until(() => sentTo(overlay, "morse:mini").at(-1)?.on === false, "morse:mini off");
  await until(() => host.windows.get(overlay).bounds.width === full.width, "full size again");
  assert.deepEqual(host.windows.get(overlay).bounds, full, "where it was");

  // Minimized, then the shortcut in the same app (the person is working there): the whole overlay again.
  host.ipc(overlay, "morse:minimize", { on: true });
  await until(() => host.windows.get(overlay).bounds.width === 360, "minimized");
  host.windows.get(overlay).focused = false; // the person clicked back into the app
  host.emit("shortcut", { accelerator });
  await until(() => sentTo(overlay, "morse:mini").at(-1)?.on === false, "brought back by the shortcut");
  assert.deepEqual(host.windows.get(overlay).bounds, full);
  assert.equal(host.windows.get(overlay).visible, true);
});

test("the list of sessions: the overlay's sessions with how each is going; End ends one, and the app gets a fresh one", async () => {
  const shown = lastOpen();
  const listed = await host.invoke(overlay, "morse:apps");
  assert.equal(listed.ok, true);
  const [x] = listed.value.sessions;
  assert.equal(x.id, shown.sessionId);
  assert.equal(x.name, "Spotify");
  assert.equal(x.current, true, "the one on screen is marked");
  assert.equal(x.state, "preview");
  assert.equal(x.request, "add a tea timer");
  assert.equal((await host.invoke(overlay, "morse:end", { sessionId: 42 })).value.ok, false, "an id is a string");
  assert.equal((await host.invoke(overlay, "morse:end", { sessionId: "not-open" })).value.ok, false, "and one of the overlay's sessions");
  // One the command line opened: not the overlay's to end.
  const { createClient } = await import("../../src/service/client.js");
  const cli = createClient();
  const theirs = await cli.call("session.open", {});
  assert.equal((await host.invoke(overlay, "morse:end", { sessionId: theirs.sessionId })).value.ok, false, "the command line's session is left alone");
  assert.ok((await sessionsOpen()).some((y) => y.id === theirs.sessionId));
  await cli.call("session.close", { sessionId: theirs.sessionId });
  cli.close();
  const opens = sentTo(overlay, "morse:open").length;
  assert.equal((await host.invoke(overlay, "morse:end", { sessionId: x.id })).value.ok, true);
  assert.deepEqual((await sessionsOpen()).filter((y) => y.id === x.id), [], "ended in the service");
  const fresh = await until(() => sentTo(overlay, "morse:open").slice(opens).find((o) => o.sessionId), "a fresh session over the same app");
  assert.notEqual(fresh.sessionId, x.id);
  assert.equal(fresh.view.request, "", "nothing carried over");
  // A request again, for Keep below.
  const previews = () => sentTo(overlay, "session.event").filter((e) => e.event?.type === "done").length;
  const before = previews();
  host.ipc(overlay, "morse:submit", { text: "add a tea timer" });
  await until(() => previews() > before, "the new change, done");
});

test("morse:ideas: for the app the bar is over, never one the page names; the list while Morse's server isn't there", async () => {
  const shown = lastOpen();
  assert.equal(shown.target?.name, "Spotify");
  const got = await host.invoke(overlay, "morse:ideas", { app: "Ghostty", sessionId: "someone-else" });
  assert.equal(got.ok, true);
  assert.equal(got.value.source, "list", "no MORSE_CLOUD_URL in the fake: the list");
  assert.equal(got.value.ideas.length, 8);
  const { default: IDEAS } = await import("../../src/shared/ideas.json", { with: { type: "json" } });
  const music = IDEAS.groups.find((g) => /spotify/.test(g.match)).ideas;
  assert.ok(music.includes(got.value.ideas[0]), `Spotify's own ideas first, not Ghostty's: ${got.value.ideas[0]}`);
  const again = await host.invoke(overlay, "morse:ideas");
  assert.equal(again.value.ideas.filter((i) => got.value.ideas.includes(i)).length, 0, "the next opening, other ideas");
  assert.equal((await host.invoke(parts, "morse:ideas")).error, "blocked", "only the overlay asks");
});

test("Keep saves the change and puts the overlay away", async () => {
  const from = host.calls.length;
  const keptId = lastOpen().sessionId;
  host.ipc(overlay, "morse:keep", { title: "Tea timer" });
  await host.waitFor("win.hide", (p) => p.id === overlay, { past: false });
  await until(() => host.windows.get(overlay).visible === false, "the overlay hidden");
  assert.ok(sentTo(overlay, "morse:hide").length >= 1);
  const ended = Date.now() + 3000;
  while ((await sessionsOpen()).some((y) => y.id === keptId) && Date.now() < ended) await new Promise((r) => setTimeout(r, 20));
  assert.ok(!(await sessionsOpen()).some((y) => y.id === keptId), "keeping ends the session");
  assert.equal(host.calls.slice(from).filter((c) => c.m === "tray.setMenu").length, 0, "the menu bar menu doesn't list features");
});

// What the overlay was sent from `from` on, on a channel.
const sentSince = (id, channel, from) => (host.windows.get(id)?.sent || []).slice(from).filter((m) => m.channel === channel).map((m) => m.payload);
const isAxCard = (e) => e.event?.type === "permission" && e.event.permission?.kind === "accessibility";

test("macOS Accessibility already on: the tea timer above carried on, with no card and nothing shown by macOS", async () => {
  assert.ok(host.callsOf("perm.accessibility").some((p) => p.ask === false), "the shell checked");
  assert.ok(!host.callsOf("perm.accessibility").some((p) => p.ask === true), "macOS was never asked to show anything");
  assert.ok(!sentTo(overlay, "session.event").some(isAxCard), "no card");
});

// Opens the overlay over the app in front and asks for a tea timer; resolves
// with the overlay's sent-list index from just before the request.
async function teaTimer() {
  // A new session: closing the overlay only puts it away, so end the ones an
  // earlier test left open (as End in the list of sessions does).
  if (host.windows.get(overlay).visible) {
    host.ipc(overlay, "morse:close");
    await until(() => host.windows.get(overlay).visible === false, "the overlay put away");
  }
  for (const x of await sessionsOpen()) if (x.reusable) assert.equal((await host.invoke(overlay, "morse:end", { sessionId: x.id })).value.ok, true);
  const opens = sentTo(overlay, "morse:open").length;
  host.emit("shortcut", { accelerator });
  await until(() => sentTo(overlay, "morse:open").slice(opens).some((o) => o.sessionId), "a new session");
  const from = host.windows.get(overlay).sent.length;
  host.ipc(overlay, "morse:submit", { text: "add a tea timer" });
  return from;
}

test("macOS Accessibility off: the card; Open Settings asks macOS; once it's on, the request carries on by itself", async () => {
  let on = false;
  host.answers["perm.accessibility"] = () => ({ trusted: on });
  const from = await teaTimer();
  const card = await until(() => sentSince(overlay, "session.event", from).find(isAxCard), "the Accessibility card");
  assert.equal(card.event.permission.app, "Spotify");
  assert.ok(!host.callsOf("perm.accessibility").some((p) => p.ask === true), "nothing shown by macOS before the person asks");
  const asks = host.callsOf("perm.accessibility").length;
  host.ipc(overlay, "morse:accessibility");
  await host.waitFor("perm.accessibility", (p) => p.ask === true, { past: true });
  await until(() => sentSince(overlay, "morse:accessibility", from).some((m) => m.state === "waiting"), "the card told it's waiting");
  await until(() => host.callsOf("perm.accessibility").length > asks + 1, "a check while the person is in System Settings", 4000);
  assert.ok(!sentSince(overlay, "session.event", from).some((e) => e.event?.type === "preview"), "nothing goes on before it's on");
  on = true; // the person turns Morse on in System Settings
  await until(() => sentSince(overlay, "session.event", from).some((e) => e.event?.type === "preview"), "the request carried on", 6000);
  assert.ok(sentSince(overlay, "morse:accessibility", from).some((m) => m.state === "on"));
  const n = host.callsOf("perm.accessibility").length;
  await new Promise((r) => setTimeout(r, 1300));
  assert.equal(host.callsOf("perm.accessibility").length, n, "no more checks once it's on");
  delete host.answers["perm.accessibility"];
  host.ipc(overlay, "morse:close");
  await until(() => host.windows.get(overlay).visible === false, "the overlay put away");
});

test("macOS Accessibility, Not now: the wait stops, and the request goes on without it", async () => {
  host.answers["perm.accessibility"] = () => ({ trusted: false });
  const from = await teaTimer();
  const card = await until(() => sentSince(overlay, "session.event", from).find(isAxCard), "the Accessibility card");
  host.ipc(overlay, "morse:accessibility");
  await host.waitFor("perm.accessibility", (p) => p.ask === true, { past: false });
  host.ipc(overlay, "morse:answer", { id: card.event.id, grant: false });
  await until(() => sentSince(overlay, "session.event", from).some((e) => e.event?.type === "preview"), "the request went on");
  const n = host.callsOf("perm.accessibility").length;
  await new Promise((r) => setTimeout(r, 1300));
  assert.equal(host.callsOf("perm.accessibility").length, n, "no more checks after Not now");
  host.ipc(overlay, "morse:close");
  await until(() => host.windows.get(overlay).visible === false, "the overlay put away");
});

test("macOS Accessibility: closing the overlay while waiting stops the wait", async () => {
  const from = await teaTimer();
  await until(() => sentSince(overlay, "session.event", from).find(isAxCard), "the Accessibility card");
  host.ipc(overlay, "morse:accessibility");
  await host.waitFor("perm.accessibility", (p) => p.ask === true, { past: false });
  host.ipc(overlay, "morse:close");
  await until(() => host.windows.get(overlay).visible === false, "the overlay put away");
  const n = host.callsOf("perm.accessibility").length;
  await new Promise((r) => setTimeout(r, 1300));
  assert.equal(host.callsOf("perm.accessibility").length, n, "no more checks once it's closed");
  delete host.answers["perm.accessibility"];
});

test("the Morse window: Settings… in the menu bar menu opens it on Settings, shown when ready, and only it gets the settings channels", async () => {
  const items = host.callsOf("tray.setMenu").at(-1).items;
  host.emit("tray.item", { id: menuItem(items, "Settings…").id });
  const made = (await host.waitFor("win.create", (p) => p.page === "settings", { past: true })).p;
  settings = made.id;
  assert.equal(made.show, false);
  assert.equal(made.title, "Morse");
  assert.equal(made.query, "page=settings", "the Settings page: changes to Morse never restyle it, so their switch is always there");
  // An ordinary window: bigger to start, the person can resize it down to a minimum, and the shell hears where they leave it.
  assert.deepEqual([made.width, made.height, made.resizable, made.minWidth, made.minHeight, made.reportBounds], [960, 700, true, 680, 480, true]);
  await host.waitFor("win.show", (p) => p.id === settings, { past: true });
  const list = await host.invoke(settings, "keys:list");
  assert.equal(list.ok, true);
  assert.ok(Array.isArray(list.value.keys));
  const set = await host.invoke(settings, "keys:set", { name: "weather_key", value: "secret-value-1234" });
  assert.deepEqual(set.value, { ok: true, name: "weather_key" });
  assert.equal((await host.invoke(settings, "keys:set", { name: "", value: "x" })).error, "Give the key a name and paste the key.");
  host.ipc(settings, "settings:ready");
  await until(() => sentTo(settings, "settings:state").length, "the settings sent to the Morse window");
  assert.equal(sentTo(settings, "settings:state").at(-1).hotkeyTaken, false, "the shortcut is Morse's");
  assert.equal("reduceMotion" in sentTo(settings, "settings:state").at(-1), false, "Morse follows the computer's reduce motion");
  assert.equal(sentTo(settings, "update:state")[0].state, "off", "no update feed in a development run");
  // No value ever goes back to a page.
  for (const w of host.windows.values()) assert.doesNotMatch(JSON.stringify(w.sent), /secret-value-1234/);
  // Settings… again: the same window comes forward.
  host.emit("tray.item", { id: menuItem(host.callsOf("tray.setMenu").at(-1).items, "Settings…").id });
  await until(() => host.callsOf("win.focus").some((p) => p.id === settings), "the Morse window focused");
  assert.equal(host.callsOf("win.create").filter((p) => p.page === "settings").length, 1);
});

test("the Morse window remembers where the person left it, and opens there next time", async () => {
  const { app, BOUNDS_SETTLE_MS } = await import("../../app/host/electron.js");
  const { readFileSync, existsSync } = await import("node:fs");
  const file = path.join(app.getPath("userData"), "morse-window.json");
  // The person drags and resizes it: many events, one save once they stop.
  host.windows.get(settings).bounds = { x: 200, y: 100, width: 1000, height: 720 };
  const asks = host.callsOf("win.getBounds").length;
  for (let i = 0; i < 5; i++) host.emit("win.event", { win: settings, type: "bounds" });
  await until(() => existsSync(file) && JSON.parse(readFileSync(file, "utf8")).width === 1000, "saved", BOUNDS_SETTLE_MS + 3000);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { x: 200, y: 100, width: 1000, height: 720 });
  assert.equal(host.callsOf("win.getBounds").length - asks, 1, "asked the host once, after the drag");
  // The overlay doesn't report its moves: the shell moves it itself.
  assert.notEqual(host.callsOf("win.create").find((p) => p.page === "overlay").reportBounds, true);
});

test("changes to Morse itself: Morse first among the apps; its items, bar buttons and pages; one switch for all", async () => {
  // The picker lists Morse first, marked as Morse itself.
  const apps = (await host.invoke(overlay, "morse:apps")).value.apps;
  assert.equal(apps[0].name, "Morse");
  assert.equal(apps[0].self, true);
  assert.equal(apps.filter((a) => a.self).length, 1);

  // A kept change to Morse, as the service's watcher puts it back.
  const { createClient } = await import("../../src/service/client.js");
  const c = createClient();
  await c.open();
  const mod = await c.call("mods.save", { mod: {
    morse: 2, id: "self-notes", title: "Notes in Morse", request: "", createdAt: "2026-01-01T00:00:00Z", active: true,
    match: { id: "morse", name: "Morse", kind: "morse" },
    parts: [
      { kind: "self", surface: "style", page: "window", css: "[data-morse=added]{outline:1px solid red}" },
      { kind: "self", surface: "panel", key: "notes", title: "Notes", html: "<p>hi</p>" },
      { kind: "self", surface: "command", key: "sum", label: "Summarize", request: "summarize this" },
      { kind: "self", surface: "tray", key: "open", label: "Open notes", panel: "notes" },
      { kind: "self", surface: "tray", key: "ask", label: "List my notes", request: "list my notes here" },
    ],
  } });
  const panelId = `${mod.id}:notes`;
  // Each page gets its own share, and only it. The items are the Morse
  // window's now (the menu bar menu has none), without their requests.
  const toWindow = await until(() => sentTo(settings, "morse:self").find((p) => p.panels.length === 1 && p.items?.length === 2), "the Morse window's share");
  assert.deepEqual(toWindow.panels.map((p) => [p.id, p.title, p.html]), [[panelId, "Notes", "<p>hi</p>"]]);
  assert.deepEqual(toWindow.items.map((i) => [i.label, i.panel ?? null, "request" in i]), [["Open notes", panelId, false], ["List my notes", null, false]]);
  assert.match(toWindow.css, /outline/);
  assert.equal(toWindow.commands, undefined, "the window doesn't get the bar's buttons");
  assert.doesNotMatch(JSON.stringify(sentTo(settings, "morse:self")), /list my notes here/, "a request stays in the shell");
  const toBar = await until(() => sentTo(overlay, "morse:self").find((p) => p.commands.length === 1), "the bar's share");
  assert.deepEqual(toBar.commands.map((x) => [x.label, x.request]), [["Summarize", "summarize this"]]);
  assert.equal(toBar.css, "", "window-only CSS stays out of the bar");
  assert.equal(toBar.panels, undefined, "the bar never gets a page's code");
  assert.equal(toBar.items, undefined, "nor the window's items");
  assert.equal(host.callsOf("tray.setMenu").length, 1, "the menu bar menu stays as it was");

  // An item that opens a page: the Morse window shows it.
  const openId = toWindow.items[0].id;
  host.ipc(settings, "features:action", { action: "self.run", id: openId });
  await until(() => sentTo(settings, "settings:page").some((p) => p.page === "panel" && p.id === panelId), "the page opened");
  // An item that asks for something: the bar opens over the app the person was
  // in (on macOS, the one behind the Morse window), and sends the request as typed.
  assert.equal((await host.invoke(settings, "settings:set", { loginSet: true })).ok, true);
  host.answers["app.frontmost"] = { pid: 4242, name: "Spotify", path: "/Applications/Spotify.app" };
  host.ipc(settings, "features:action", { action: "self.run", id: toWindow.items[1].id });
  await until(() => sentTo(overlay, "morse:run").some((r) => r.text === "list my notes here"), "the request sent to the bar");
  host.ipc(overlay, "morse:close");
  delete host.answers["app.frontmost"];
  assert.equal((await host.invoke(settings, "settings:set", { loginSet: false })).ok, true);
  // Only the Morse window runs them.
  const runs = sentTo(overlay, "morse:run").length;
  host.ipc(overlay, "features:action", { action: "self.run", id: toWindow.items[1].id });
  host.ipc(parts, "features:action", { action: "self.run", id: toWindow.items[1].id });
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(sentTo(overlay, "morse:run").length, runs);

  // Its bridge: the Morse window only, and only its own change's features (this one has none).
  assert.equal((await host.invoke(overlay, "self:bridge", { panel: panelId, req: {} })).error, "blocked");
  assert.equal((await host.invoke(parts, "self:bridge", { panel: panelId, req: {} })).error, "blocked");
  const r = await host.invoke(settings, "self:bridge", { panel: panelId, req: { op: "backend", feature: "notes", path: "/" } });
  assert.equal(r.ok, false);
  assert.match(r.error, /isn't part of this page's change/);
  assert.equal((await host.invoke(settings, "self:bridge", { req: {} })).error, "Which page?");

  // The switch, in Settings: everything off (each page told), and back on.
  assert.equal((await host.invoke(settings, "settings:set", { selfChanges: false })).ok, true);
  await until(() => sentTo(overlay, "morse:self").at(-1)?.on === false && sentTo(settings, "morse:self").at(-1)?.on === false, "both pages told it's off");
  await until(() => sentTo(settings, "morse:self").at(-1)?.items.length === 0, "its items went with it");
  assert.equal((await host.invoke(settings, "settings:set", { selfChanges: true })).ok, true);
  await until(() => sentTo(overlay, "morse:self").at(-1)?.on === true && sentTo(overlay, "morse:self").at(-1)?.commands.length === 1, "back on");

  // Removed: gone from every page.
  await c.call("mods.remove", { id: mod.id });
  await until(() => sentTo(settings, "morse:self").at(-1)?.panels.length === 0 && sentTo(settings, "morse:self").at(-1)?.items.length === 0, "the page and items gone");
  c.close();
});

test("the Morse window's Features page: your features by app, turned off and on there; the server's leftovers apart", async () => {
  const from = host.windows.get(settings).sent.length;
  host.ipc(settings, "features:action", { action: "status" });
  const state = await until(() => sentSince(settings, "morse:state", from).at(-1), "the Features page's state");
  const tea = state.mods.find((m) => m.title === "Tea timer");
  assert.ok(tea, "the feature kept above, listed");
  assert.equal(tea.active !== false, true);
  assert.equal(typeof state.backend.running, "boolean");
  // Off, from the Morse window: the page is sent again, with it off.
  host.ipc(settings, "features:action", { action: "mod.toggle", id: tea.id });
  await until(() => sentSince(settings, "morse:state", from).some((s) => s.mods.find((m) => m.id === tea.id)?.active === false), "turned off");
  host.ipc(settings, "features:action", { action: "mod.toggle", id: tea.id });
  await until(() => sentSince(settings, "morse:state", from).at(-1)?.mods.find((m) => m.id === tea.id)?.active === true, "back on");
  // A change made elsewhere (the overlay, the command line) shows here by itself.
  const { createClient } = await import("../../src/service/client.js");
  const c = createClient();
  await c.open();
  const n = sentSince(settings, "morse:state", from).length;
  await c.call("mods.toggle", { id: tea.id, active: false });
  await until(() => sentSince(settings, "morse:state", from).slice(n).some((s) => s.mods.find((m) => m.id === tea.id)?.active === false), "sent again on mods.changed");
  await c.call("mods.toggle", { id: tea.id, active: true });
  c.close();
  // Only the Morse window can turn features off.
  const before = sentSince(settings, "morse:state", from).length;
  host.ipc(overlay, "features:action", { action: "mod.toggle", id: tea.id });
  await new Promise((r) => setTimeout(r, 100));
  const after = sentSince(settings, "morse:state", from).slice(before);
  assert.ok(after.every((s) => s.mods.find((m) => m.id === tea.id)?.active !== false), "the overlay can't");
  // Nonsense is ignored, and the page still gets its state.
  const m = sentSince(settings, "morse:state", from).length;
  host.ipc(settings, "features:action", { action: "mod.toggle", id: "" });
  host.ipc(settings, "features:action", { action: "rm -rf" });
  await until(() => sentSince(settings, "morse:state", from).length >= m + 2, "answered both");
});

test("the Morse window: Let Morse use your apps (macOS): where it is, and Allow waits until it's on", async () => {
  const mac = process.platform === "darwin";
  host.ipc(settings, "settings:ready");
  await until(() => sentTo(settings, "perms:state").length, "the permission sent to the Morse window");
  assert.deepEqual(sentTo(settings, "perms:state").at(-1), { accessibility: mac ? "on" : null }, "the fake host says it's on; off a Mac there's no row");
  let on = false;
  host.answers["perm.accessibility"] = () => ({ trusted: on });
  const from = host.windows.get(settings).sent.length;
  host.emit("win.event", { win: settings, type: "focus" }); // back from System Settings
  await until(() => sentSince(settings, "perms:state", from).length, "checked again on focus");
  host.ipc(settings, "perms:allow");
  await host.waitFor("perm.accessibility", (p) => p.ask === true, { past: false });
  on = true;
  if (mac) {
    await until(() => sentSince(settings, "perms:state", from).some((m) => m.accessibility === "waiting"), "waiting");
    await until(() => sentSince(settings, "perms:state", from).some((m) => m.accessibility === "on"), "on", 4000);
  } else {
    await new Promise((r) => setTimeout(r, 1200));
    assert.ok(sentSince(settings, "perms:state", from).every((m) => m.accessibility === null));
  }
  delete host.answers["perm.accessibility"];
});

test("the person closes the Morse window: its channels stop answering", async () => {
  host.emit("win.event", { win: settings, type: "closed" });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal((await host.invoke(settings, "keys:list")).error, "blocked");
});

test("Morse opened again (the Dock, Start) before the welcome is done: the Morse window comes up, once, where the person left it", async () => {
  const before = host.callsOf("win.create").filter((p) => p.page === "settings").length;
  host.emit("app.second-instance", { argv: ["Morse"] });
  await until(() => host.callsOf("win.create").filter((p) => p.page === "settings").length === before + 1, "the Morse window opened");
  const again = host.callsOf("win.create").filter((p) => p.page === "settings").at(-1);
  assert.deepEqual([again.x, again.y, again.width, again.height], [200, 100, 1000, 720], "where it was left");
  const win = host.callsOf("win.create").filter((p) => p.page === "settings").at(-1).id;
  // macOS's Dock icon (activate) brings the same window forward, not a second one.
  host.emit("app.activate", {});
  await until(() => host.callsOf("win.focus").some((p) => p.id === win), "the Morse window focused");
  assert.equal(host.callsOf("win.create").filter((p) => p.page === "settings").length, before + 1);
  // Its old Pick an app button is gone, and so is the channel.
  const picks = sentTo(overlay, "morse:open").filter((o) => o.pick).length;
  host.ipc(win, "morse:pick");
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(sentTo(overlay, "morse:open").filter((o) => o.pick).length, picks);
});

test("the Dock icon (activate) once the welcome is done: on macOS the overlay over the app the person was in, or the app list", async () => {
  host.ipc(overlay, "morse:close");
  const win = host.callsOf("win.create").filter((p) => p.page === "settings").at(-1).id;
  assert.equal((await host.invoke(win, "settings:set", { loginSet: true })).ok, true);
  const asks = [];
  host.answers["app.frontmost"] = (p) => { asks.push(p); return { pid: 4242, name: "Spotify", path: "/Applications/Spotify.app" }; };
  const from = sentTo(overlay, "morse:open").length;
  const focused = host.callsOf("win.focus").filter((p) => p.id === win).length;
  host.emit("app.activate", {});
  if (process.platform !== "darwin") {
    // Elsewhere the Morse window, as before.
    await until(() => host.callsOf("win.focus").filter((p) => p.id === win).length > focused, "the Morse window");
  } else {
    const open = await until(() => sentTo(overlay, "morse:open").slice(from).find((o) => !o.pick && o.target?.name), "the overlay over the app behind Morse");
    assert.equal(open.target.name, "Spotify");
    assert.deepEqual(asks[0], { besideMorse: true, activate: true }, "the app the person was in, made active again");
    assert.equal(host.callsOf("win.focus").filter((p) => p.id === win).length, focused, "not the Morse window");
    await until(() => sentTo(overlay, "morse:session").some((o) => o.target?.name === "Spotify"), "the session over it");
    // Nothing behind Morse (no other app has a window): the list of apps.
    host.ipc(overlay, "morse:close");
    host.answers["app.frontmost"] = () => null;
    const picks = sentTo(overlay, "morse:open").filter((o) => o.pick).length;
    host.emit("app.activate", {});
    await until(() => sentTo(overlay, "morse:open").filter((o) => o.pick).length === picks + 1, "the app list");
  }
  host.ipc(overlay, "morse:close");
  delete host.answers["app.frontmost"];
  // Before the welcome is done, the Dock icon opens the Morse window (above).
  assert.equal((await host.invoke(win, "settings:set", { loginSet: false })).ok, true);
});

test("morse:ideas while the bar's session opens: at once, for the app the host read in front, never one the page names", async () => {
  host.ipc(overlay, "morse:close");
  await until(() => host.windows.get(overlay).visible === false, "the overlay put away");
  host.answers["app.frontmost"] = { pid: 4242, name: "Spotify", path: "/Applications/Spotify.app" };
  // Hold the shell between the session coming back and the bar being given it:
  // app.pids is asked before the bar shows, then again once the session is open.
  let n = 0, release;
  const held = new Promise((r) => { release = r; });
  host.answers["app.pids"] = () => (++n === 1 ? [] : held.then(() => []));
  const opens = sentTo(overlay, "morse:open").length, sessions = sentTo(overlay, "morse:session").length;
  host.emit("shortcut", { accelerator });
  const early = await until(() => sentTo(overlay, "morse:open")[opens], "the bar, drawn before its session");
  assert.equal(early.pending, true);
  await until(() => n >= 2, "the session open, the shell holding");
  const got = await host.invoke(overlay, "morse:ideas", { app: "Ghostty", path: "/Applications/Ghostty.app" });
  assert.equal(got.ok, true);
  assert.equal(sentTo(overlay, "morse:session").length, sessions, "answered with no session yet");
  assert.equal(got.value.ideas.length, 8);
  const { default: IDEAS } = await import("../../src/shared/ideas.json", { with: { type: "json" } });
  const music = IDEAS.groups.find((g) => /spotify/.test(g.match)).ideas;
  assert.ok(music.includes(got.value.ideas[0]), `Spotify's ideas, from the app in front, not the page's Ghostty: ${got.value.ideas[0]}`);
  release();
  delete host.answers["app.pids"];
  await until(() => sentTo(overlay, "morse:session")[sessions], "the session for the bar");
  delete host.answers["app.frontmost"];
});

test("a click on the menu bar icon: the Morse window until the welcome is done, then the bar over the app in front, and again to put it away", async () => {
  host.ipc(overlay, "morse:close");
  await until(() => host.windows.get(overlay).visible === false, "the overlay put away");
  const win = host.callsOf("win.create").filter((p) => p.page === "settings").at(-1).id;
  // Welcome not done: the Morse window (its welcome), not the bar.
  const opens = sentTo(overlay, "morse:open").length;
  const focused = host.callsOf("win.focus").filter((p) => p.id === win).length;
  host.emit("tray.click", {});
  await until(() => host.callsOf("win.focus").filter((p) => p.id === win).length > focused, "the Morse window");
  assert.equal(sentTo(overlay, "morse:open").length, opens, "no bar yet");
  // Welcome done: the bar over the app in front, like the shortcut, and no menu.
  assert.equal((await host.invoke(win, "settings:set", { loginSet: true })).ok, true);
  host.emit("win.event", { win, type: "blur" });
  host.emit("tray.click", {});
  const open = await until(() => sentTo(overlay, "morse:open").slice(opens).find((o) => o.sessionId), "the bar with a session");
  assert.equal(open.target.name, "Spotify");
  assert.equal(host.windows.get(overlay).visible, true);
  assert.equal(host.callsOf("tray.popUp").length, 0, "the click never opens the menu");
  // Clicked again while the bar is up and focused: put away, as the shortcut does.
  await until(() => host.windows.get(overlay).focused, "the bar focused");
  host.emit("tray.click", {});
  await until(() => host.windows.get(overlay).visible === false, "put away");
  assert.equal((await host.invoke(win, "settings:set", { loginSet: false })).ok, true);
});

test("the bar's Settings button: the Morse window opens above the bar, not behind it, and stays where the person put it once clear", async () => {
  const { overlaps } = await import("../../app/shell.js");
  const opens = sentTo(overlay, "morse:open").length;
  host.emit("shortcut", { accelerator });
  // The session's open places the bar over the app; only then does its page say how tall it is.
  await until(() => sentTo(overlay, "morse:open").slice(opens).some((o) => o.sessionId), "the bar with a session");
  await until(() => host.windows.get(overlay).visible, "the bar up");
  // The bar's card reports its height, as the page does: the window follows it.
  host.ipc(overlay, "morse:size", { height: 220 });
  await until(() => host.windows.get(overlay).bounds.height === 220, "the bar its real size");
  const win = host.callsOf("win.create").filter((p) => p.page === "settings").at(-1).id;
  // The person left the Morse window right where the bar is (the host knows; the shell asks it).
  host.windows.get(win).bounds = { ...host.windows.get(overlay).bounds };
  const from = host.callsOf("win.setBounds").length;
  host.ipc(overlay, "morse:settings", {});
  const moved = await until(() => host.callsOf("win.setBounds").slice(from).find((p) => p.id === win), "the Morse window moved");
  const bar = host.windows.get(overlay).bounds;
  assert.equal(overlaps(moved, bar), false, "clear of the bar");
  assert.ok(moved.y + moved.height <= bar.y, "above it");
  assert.equal(sentTo(win, "settings:page").at(-1).page, "settings");
  // Already clear: the gear again leaves it where it is.
  const n = host.callsOf("win.setBounds").filter((p) => p.id === win).length;
  host.ipc(overlay, "morse:settings", {});
  await until(() => host.callsOf("win.focus").filter((p) => p.id === win).length, "focused");
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(host.callsOf("win.setBounds").filter((p) => p.id === win).length, n);
  host.ipc(overlay, "morse:close");
  await until(() => host.windows.get(overlay).visible === false, "the bar put away");
});

test("the host knows the app in front: the bar is drawn at the shortcut, focused, and the session fills it in", async () => {
  host.ipc(overlay, "morse:close");
  await until(() => host.windows.get(overlay).visible === false, "the overlay put away");
  host.answers["app.frontmost"] = { pid: 4242, name: "Spotify", path: "/Applications/Spotify.app" };
  const opens = sentTo(overlay, "morse:open").length, sessions = sentTo(overlay, "morse:session").length;
  const from = host.calls.length;
  host.emit("shortcut", { accelerator });
  const session = await until(() => sentTo(overlay, "morse:session")[sessions], "the session for the bar");
  const early = sentTo(overlay, "morse:open").slice(opens);
  assert.equal(early.length, 1, "drawn once: the session fills it in, it isn't drawn again");
  assert.equal(early[0].pending, true);
  assert.equal(early[0].sessionId, null);
  assert.equal(early[0].target.name, "Spotify", "the app's name from the host, at once");
  // Its first ideas: with it, when the service had them within a few ms; else handed over on its first ask.
  const firstIdeas = early[0].ideas?.ideas || [];
  const { default: IDEAS_JSON } = await import("../../src/shared/ideas.json", { with: { type: "json" } });
  const spotifyIdeas = IDEAS_JSON.groups.find((g) => /spotify/.test(g.match)).ideas;
  if (firstIdeas.length) {
    assert.equal(firstIdeas.length, 8);
    assert.ok(spotifyIdeas.includes(firstIdeas[0]), `the app in front's: ${firstIdeas[0]}`);
    assert.equal(early[0].ideas.source, "list", "no Morse's server in the fake: the list");
  }
  assert.ok(session.sessionId);
  assert.equal(session.target.name, "Spotify");
  assert.equal(session.target.pid, 4242, "the session is on the app the host named");
  const calls = host.calls.slice(from);
  const at = (test) => calls.findIndex(test);
  const asked = at((c) => c.m === "app.frontmost");
  const shown = at((c) => c.m === "win.showInactive" && c.p.id === overlay);
  const focused = at((c) => c.m === "win.focus" && c.p.id === overlay);
  const drawn = at((c) => c.m === "win.send" && c.p.channel === "morse:open");
  const filled = at((c) => c.m === "win.send" && c.p.channel === "morse:session");
  assert.ok(asked >= 0 && asked < shown, "asked the host which app is in front before showing (so it's not Morse)");
  assert.ok(shown < focused && focused < filled && drawn < filled, "shown, focused and drawn before the session came");
  assert.ok(sentTo(overlay, "morse:mods").length >= 1);

  // Again over the same app: the name the service gave last time, whatever the host calls it.
  host.ipc(overlay, "morse:close");
  await until(() => host.windows.get(overlay).visible === false, "the overlay put away");
  host.answers["app.frontmost"] = { pid: 4242, name: "Spotify Music", path: "/Applications/Spotify.app" };
  const opens2 = sentTo(overlay, "morse:open").length;
  host.emit("shortcut", { accelerator });
  const again = await until(() => sentTo(overlay, "morse:open")[opens2], "the bar again");
  assert.equal(again.target.name, "Spotify");

  // The shortcut in Morse's own window: the app list, no session.
  host.ipc(overlay, "morse:close");
  await until(() => host.windows.get(overlay).visible === false, "the overlay put away");
  host.answers["app.frontmost"] = { pid: process.pid, name: "Morse", path: null };
  const opens3 = sentTo(overlay, "morse:open").length;
  host.emit("shortcut", { accelerator });
  const pick = await until(() => sentTo(overlay, "morse:open")[opens3], "the app list");
  assert.equal(pick.pick, true);
  assert.notEqual(pick.pending, true);
  delete host.answers["app.frontmost"];
});

test("a feature's ctx.notify: shown by the app as a system notification; a click opens the Features page", async () => {
  const { fakeNotes } = await import("../service/fakes.js");
  const before = host.callsOf("notify.show").length;
  fakeNotes.queue.push({ feature: "price-watch", title: "The price dropped", body: "Headphones are $40 now." });
  const shown = (await host.waitFor("notify.show", (p) => p.title === "The price dropped", { past: true })).p;
  assert.equal(host.callsOf("notify.show").length, before + 1, "shown once, by the app (not also by the service)");
  assert.match(shown.body, /^Headphones are \$40 now\. · From price-watch$/);
  const windows = host.callsOf("win.create").filter((p) => p.page === "settings").length;
  const pages = (id) => (host.windows.get(id)?.sent || []).filter((m) => m.channel === "settings:page" && m.payload?.page === "backend").length;
  const sentBefore = [...host.windows.keys()].reduce((n, id) => n + pages(id), 0);
  host.emit("notify.click", { id: shown.id });
  await until(() => host.callsOf("win.create").filter((p) => p.page === "settings").length > windows
    || [...host.windows.keys()].reduce((n, id) => n + pages(id), 0) > sentBefore, "the Morse window on its Features page");
});

test("the host goes away: the shell quits the way it always does, then exits", async () => {
  host.close();
  await until(() => host.exited !== null, "the shell to exit");
  assert.equal(host.exited, 0);
  // The in-process service stopped with it.
  const { ping } = await import("../../src/service/client.js");
  assert.equal((await ping({ timeout: 300 })).up, false);
  rmSync(HOME, { recursive: true, force: true });
});
