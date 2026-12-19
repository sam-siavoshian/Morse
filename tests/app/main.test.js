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
delete process.env.MORSE_UPDATE_URL;

// Started with the computer (--login): Morse stays out of sight until the shortcut.
const host = createFakeHost({ hello: { userData: path.join(HOME, "profile"), argv: ["Morse", "--login"] } });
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

test("startup: hello, the tray and its menu, the shortcut, the overlay made hidden; quiet at login", async () => {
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
  const menu = await until(() => host.callsOf("tray.setMenu").map((m) => m.items).find((items) => menuItem(items, "Quit Morse") && /over any app/.test(items[0].label)), "the tray menu once the service is up");
  assert.ok(menuItem(menu, "Settings…") && menuItem(menu, "Open Morse here").enabled);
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
  assert.deepEqual(host.windows.get(overlay).mouse, { ignore: true, forward: true });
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

test("Keep saves the change and puts the overlay away; the tray lists the new mod", async () => {
  const from = host.calls.length;
  host.ipc(overlay, "morse:keep", { title: "Tea timer" });
  await host.waitFor("win.hide", (p) => p.id === overlay, { past: false });
  await until(() => host.windows.get(overlay).visible === false, "the overlay hidden");
  assert.ok(sentTo(overlay, "morse:hide").length >= 1);
  await until(() => host.calls.slice(from).some((c) => c.m === "tray.setMenu" && menuItem(c.p.items, "Your mods")?.submenu?.some((app) => app.submenu?.some((m) => m.label === "Tea timer"))), "the kept mod in the tray menu");
});

test("the Morse window: opened from the tray menu, shown when ready, and only it gets the settings channels", async () => {
  const items = host.callsOf("tray.setMenu").at(-1).items;
  host.emit("tray.item", { id: menuItem(items, "Settings…").id });
  const made = (await host.waitFor("win.create", (p) => p.page === "settings", { past: true })).p;
  settings = made.id;
  assert.equal(made.show, false);
  assert.equal(made.title, "Morse");
  await host.waitFor("win.show", (p) => p.id === settings, { past: true });
  const list = await host.invoke(settings, "keys:list");
  assert.equal(list.ok, true);
  assert.ok(Array.isArray(list.value.keys));
  const set = await host.invoke(settings, "keys:set", { name: "weather_key", value: "secret-value-1234" });
  assert.deepEqual(set.value, { ok: true, name: "weather_key" });
  assert.equal((await host.invoke(settings, "keys:set", { name: "", value: "x" })).error, "Give the key a name and paste the key.");
  host.ipc(settings, "settings:ready");
  await until(() => sentTo(settings, "settings:state").length, "the settings sent to the Morse window");
  assert.equal(sentTo(settings, "update:state")[0].state, "off", "no update feed in a development run");
  // No value ever goes back to a page.
  for (const w of host.windows.values()) assert.doesNotMatch(JSON.stringify(w.sent), /secret-value-1234/);
  // The tray's own Settings entry again: the same window comes forward.
  host.emit("tray.item", { id: menuItem(host.callsOf("tray.setMenu").at(-1).items, "Settings…").id });
  await until(() => host.callsOf("win.focus").some((p) => p.id === settings), "the Morse window focused");
  assert.equal(host.callsOf("win.create").filter((p) => p.page === "settings").length, 1);
});

test("changes to Morse itself: Morse first among the apps; its menu items, bar buttons and pages; one switch for all", async () => {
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
    ],
  } });
  const panelId = `${mod.id}:notes`;
  // A menu item's id belongs to the menu last set, so each click reads the latest menu.
  const lastMenu = () => host.callsOf("tray.setMenu").at(-1)?.items || [];
  const menu = await until(() => menuItem(lastMenu(), "Open notes") && menuItem(lastMenu(), "Changes to Morse") && lastMenu(), "the change's item and the switch in the menu");
  assert.equal(menuItem(menu, "Changes to Morse").type, "checkbox");
  assert.equal(menuItem(menu, "Changes to Morse").checked, true);
  // Each page gets its own share, and only it.
  const toWindow = await until(() => sentTo(settings, "morse:self").find((p) => p.panels.length === 1), "the Morse window's share");
  assert.deepEqual(toWindow.panels.map((p) => [p.id, p.title, p.html]), [[panelId, "Notes", "<p>hi</p>"]]);
  assert.match(toWindow.css, /outline/);
  assert.equal(toWindow.commands, undefined, "the window doesn't get the bar's buttons");
  const toBar = await until(() => sentTo(overlay, "morse:self").find((p) => p.commands.length === 1), "the bar's share");
  assert.deepEqual(toBar.commands.map((x) => [x.label, x.request]), [["Summarize", "summarize this"]]);
  assert.equal(toBar.css, "", "window-only CSS stays out of the bar");
  assert.equal(toBar.panels, undefined, "the bar never gets a page's code");

  // The menu item opens its page in the Morse window.
  host.emit("tray.item", { id: menuItem(lastMenu(), "Open notes").id });
  await until(() => sentTo(settings, "settings:page").some((p) => p.page === "panel" && p.id === panelId), "the page opened");

  // Its bridge: the Morse window only, and only its own change's features (this one has none).
  assert.equal((await host.invoke(overlay, "self:bridge", { panel: panelId, req: {} })).error, "blocked");
  assert.equal((await host.invoke(parts, "self:bridge", { panel: panelId, req: {} })).error, "blocked");
  const r = await host.invoke(settings, "self:bridge", { panel: panelId, req: { op: "backend", feature: "notes", path: "/" } });
  assert.equal(r.ok, false);
  assert.match(r.error, /isn't part of this page's change/);
  assert.equal((await host.invoke(settings, "self:bridge", { req: {} })).error, "Which page?");

  // The switch: everything off (each page told), and back on.
  host.emit("tray.item", { id: menuItem(lastMenu(), "Changes to Morse").id });
  await until(() => sentTo(overlay, "morse:self").at(-1)?.on === false && sentTo(settings, "morse:self").at(-1)?.on === false, "both pages told it's off");
  await until(() => menuItem(lastMenu(), "Changes to Morse")?.checked === false, "the switch unchecked");
  assert.equal(menuItem(lastMenu(), "Open notes"), null, "its menu item went with it");
  host.emit("tray.item", { id: menuItem(lastMenu(), "Changes to Morse").id });
  await until(() => sentTo(overlay, "morse:self").at(-1)?.on === true && sentTo(overlay, "morse:self").at(-1)?.commands.length === 1, "back on");

  // Removed: gone from every page and the menu, and the switch with it.
  await c.call("mods.remove", { id: mod.id });
  await until(() => sentTo(settings, "morse:self").at(-1)?.panels.length === 0, "the page gone");
  await until(() => !menuItem(lastMenu(), "Changes to Morse"), "no switch without a change to Morse");
  c.close();
});

test("the person closes the Morse window: its channels stop answering", async () => {
  host.emit("win.event", { win: settings, type: "closed" });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal((await host.invoke(settings, "keys:list")).error, "blocked");
});

test("Morse opened again (the dock, Start): the overlay comes up to choose an app", async () => {
  host.emit("app.second-instance", { argv: ["Morse"] });
  const pick = await until(() => sentTo(overlay, "morse:open").find((o) => o.pick), "the app picker");
  assert.equal(pick.sessionId, null);
  assert.equal(host.windows.get(overlay).visible, true);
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
