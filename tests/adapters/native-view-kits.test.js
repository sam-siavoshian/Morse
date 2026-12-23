// In-window views on macOS (AppKit) and Windows (Win32), run against the
// stand-ins in helpers/frida-fake.js: the same agent source a real app gets,
// with the ObjC runtime and user32 simulated. What each test checks is where
// the controls go, that they are the toolkit's own, that clicks, typing and
// Return reach the mod's code, that Morse never reads what the person typed
// into the app, and that taking the view out leaves the window as it was.
// (The GTK builder runs against a real GTK app: native-view-live.test.js.)

import "../helpers/home.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { fakeAppKit, fakeWin32, until } from "./helpers/frida-fake.js";

const spec = (action, id = "v1") => ({ id, action: { kind: "view", ...action } });
const ELEMENTS = [
  { type: "label", id: "count", text: "0 saved" },
  { type: "button", id: "save", label: "Save for later", onClick: "return view.set('count', '1 saved');" },
  { type: "entry", id: "q", placeholder: "Find saved", onChange: "morse.lastTyped = event.value;", onSubmit: "return view.set('count', 'looked for ' + event.value);" },
  { type: "toggle", id: "only", label: "Unread only", onChange: "return view.set('count', event.value ? 'on' : 'off');" },
];

test("AppKit: in the toolbar's stack, after the anchor, made of AppKit's own controls", async () => {
  const { rt, world } = fakeAppKit();
  const v = rt.load();
  assert.equal(v.__viewToolkit(), "appkit");

  // What the agent reads first: the window's views, with labels but never what was typed.
  const tree = await v.__viewWidgets({ depth: 4 });
  assert.equal(tree.toolkit, "appkit");
  assert.equal(tree.window.title, "Mail");
  const flat = JSON.stringify(tree.window.tree);
  assert.match(flat, /"type":"NSStackView","name":"toolbar","direction":"row"/);
  assert.match(flat, /"label":"Archive"/);
  assert.doesNotMatch(flat, /secret search words/, "a field's typed text is never read");

  v.installView(spec({ anchor: { label: "Archive" }, place: "after", elements: ELEMENTS }));
  const rec = rt.installed.get("v1");
  const info = await rec.ready;
  assert.deepEqual({ ...info }, { toolkit: "appkit", in: "NSStackView", place: "after", elements: ["count", "save", "q", "only"] });
  const t = world.toolbar;
  const root = world.byId("morse-v1");
  assert.ok(root, "the view is in the window, named");
  assert.deepEqual(t.arranged.map((x) => x.identifier || x.title || "field"), ["compose", "Archive", "morse-v1", "field"], "right after Archive, before the search field");
  assert.equal(root.cls.name, "NSStackView");
  assert.equal(root.orientation, 0, "a row, like the toolbar it sits in");
  const save = world.byId("morse-v1-save"), q = world.byId("morse-v1-q"), only = world.byId("morse-v1-only"), count = world.byId("morse-v1-count");
  assert.equal(save.cls.name, "NSButton");
  assert.equal(save.title, "Save for later");
  assert.equal(only.checkbox, true);
  assert.equal(q.placeholder, "Find saved");
  assert.equal(count.editable, false);
  assert.ok(world.constraints.some((c) => c.atLeast && c.a.view === q && c.k === 160), "the field is wide enough to type in");

  // The person uses them.
  world.click(save);
  await until(() => count.value === "1 saved");
  assert.ok(rt.sent.some((m) => m.type === "tap" && m.data.element === "save" && m.data.view === "onClick"));
  world.type(q, "invoice");
  await until(() => rt.sent.some((m) => m.data?.element === "q" && m.data.view === "onChange" && m.data.value === "invoice"));
  world.enter(q);
  await until(() => count.value === "looked for invoice");
  world.click(only);
  await until(() => count.value === "on");
  assert.deepEqual(rt.reports.filter((r) => r.level === "error"), []);

  // Taken out: gone from the stack, released, and a late click does nothing.
  rec.cleanup();
  await v.__viewsSettled();
  assert.deepEqual(t.arranged.map((x) => x.identifier || x.title || "field"), ["compose", "Archive", "field"]);
  assert.ok(world.released.includes(save) && world.released.includes(root), "what Morse made is released");
  const before = rt.sent.length;
  world.click(save);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(rt.sent.length, before, "a click after it's taken out runs nothing");
});

test("AppKit: beside a button laid out by frames (pinned by Auto Layout), and in the title bar with no anchor", async () => {
  const { rt, world } = fakeAppKit();
  const v = rt.load();
  v.installView(spec({ anchor: { label: "Send" }, place: "before", elements: [{ type: "button", id: "b", label: "Schedule" }] }, "pin"));
  const pinned = await rt.installed.get("pin").ready;
  assert.equal(pinned.in, "NSView");
  const root = world.byId("morse-pin");
  assert.equal(root.superview, world.panel);
  assert.equal(root.autoresizing, false);
  const lead = world.constraints.find((c) => c.a.view === root && c.a.attr === "trailing");
  assert.ok(lead && lead.b.view === world.send && lead.b.attr === "leading" && lead.k === -8, "its trailing edge 8 points before Send");
  assert.ok(world.constraints.some((c) => c.a.view === root && c.a.attr === "centerY" && c.b.view === world.send));

  v.installView(spec({ elements: [{ type: "label", id: "s", text: "Synced" }] }, "bar"));
  const bar = await rt.installed.get("bar").ready;
  assert.equal(bar.in, "title bar");
  assert.equal(world.accessories.length, 1);
  assert.equal(world.accessories[0].layout, 2, "at the right of the title bar");
  assert.equal(world.accessories[0].window, world.win);
  assert.deepEqual([...world.accessories[0].view.frame], [120, 24], "sized to fit");
  rt.installed.get("bar").cleanup();
  rt.installed.get("pin").cleanup();
  await v.__viewsSettled();
  assert.equal(world.accessories.length, 0);
  assert.equal(world.byId("morse-pin"), null);
});

test("AppKit: an anchor that matches nothing says so", async () => {
  const { rt } = fakeAppKit();
  const v = rt.load();
  v.installView(spec({ anchor: { label: "Nope" }, elements: [{ type: "label", text: "x" }] }, "bad"));
  await assert.rejects(rt.installed.get("bad").ready, /no view in the app's window matches the anchor/);
});

test("Win32: child controls beside the anchor, in its font, laid out again when the window is resized", async () => {
  const { rt, world } = fakeWin32();
  const v = rt.load();
  assert.equal(v.__viewToolkit(), "win32");

  const tree = await v.__viewWidgets({ depth: 3 });
  assert.equal(tree.toolkit, "win32");
  const flat = JSON.stringify(tree.window.tree);
  assert.match(flat, /"type":"ToolbarPanel","name":"id:100"/);
  assert.match(flat, /"type":"Button","name":"id:102","label":"Delete"/);
  assert.doesNotMatch(flat, /private note text/, "a field's typed text is never read");

  v.installView(spec({ anchor: { name: "id:102" }, place: "after", elements: ELEMENTS }));
  const rec = rt.installed.get("v1");
  const info = await rec.ready;
  assert.equal(info.toolkit, "win32");
  assert.equal(info.in, "ToolbarPanel");
  assert.equal(info.place, "after");
  const made = world.morseKids(world.toolbar);
  assert.deepEqual(made.map((k) => k.cls), ["Static", "Button", "Edit", "Button"]);
  assert.ok(made.every((k) => k.font === world.font), "the app's own font");
  const [count, save, q, only] = made;
  assert.equal(only.style & 0xF, 3, "a check box");
  assert.equal(q.cue, "Find saved");
  // After Delete (x 76, width 70), 8 pixels on, centred on it.
  assert.equal(count.x, 76 + 70 + 8);
  for (let i = 1; i < made.length; i++) assert.ok(made[i].x > made[i - 1].x + made[i - 1].w - 1, "in a row, in order");
  for (const k of made) assert.ok(Math.abs(k.y + k.h / 2 - (8 + 24 / 2)) <= 1, `${k.cls} centred on Delete`);
  assert.ok(q.w >= 160);

  // The person uses them.
  world.click(save);
  await until(() => count.text === "1 saved");
  world.type(q, "rent");
  await until(() => rt.sent.some((m) => m.data?.element === "q" && m.data.view === "onChange" && m.data.value === "rent"));
  world.enter(q);
  await until(() => count.text === "looked for rent");
  world.click(only);
  await until(() => count.text === "on");
  assert.deepEqual(rt.reports.filter((r) => r.level === "error"), []);

  // The app moves Delete when it resizes: Morse's controls follow.
  world.delBtn.x = 76;
  world.resize(world.main, 1000, 700);
  world.delBtn.x = 200;
  world.resize(world.toolbar, 1000, 40);
  assert.equal(count.x, 200 + 70 + 8, "laid out again after the app's own resize");

  // Taken out: destroyed on the window's thread, and the app hears nothing more.
  rec.cleanup();
  await v.__viewsSettled();
  assert.deepEqual(world.morseKids(world.toolbar), []);
  assert.equal(world.toolbar.subs.length, 0, "no listener left on the app's window");
  assert.equal(q.subs.length, 0);
});

test("Win32: no anchor puts it at the top right of the window; a closed window takes the controls with it", async () => {
  const { rt, world } = fakeWin32();
  const v = rt.load();
  v.installView(spec({ elements: [{ type: "button", id: "b", label: "Sync" }] }, "tr"));
  const info = await rt.installed.get("tr").ready;
  assert.equal(info.in, "NotesMain");
  const [b] = world.morseKids(world.main);
  assert.equal(b.x + b.w, 800 - 8);
  assert.equal(b.y, 8);
  world.main.alive = false;
  rt.installed.get("tr").cleanup();
  await v.__viewsSettled();
  assert.deepEqual(rt.reports.filter((r) => r.level === "error"), [], "nothing to take out of a window that is gone");
});

test("Win32: an anchor that matches nothing says so", async () => {
  const { rt } = fakeWin32();
  const v = rt.load();
  v.installView(spec({ anchor: { label: "Nope" }, elements: [{ type: "label", text: "x" }] }, "bad"));
  await assert.rejects(rt.installed.get("bad").ready, /no control in the app's window matches the anchor/);
});

// Morse killed, or its connection gone: Frida ends the script with the views still in the app.
test("AppKit: when the script ends without an undo, a press runs nothing of Morse's and the view goes", async () => {
  const { rt, world } = fakeAppKit();
  const v = rt.load();
  v.installView(spec({ anchor: { label: "Archive" }, place: "after", elements: ELEMENTS }));
  await rt.installed.get("v1").ready;
  const save = world.byId("morse-v1-save"), q = world.byId("morse-v1-q");
  world.click(save); // its answer (view.set) is still on its way to the main thread
  const sent = rt.sent.length;
  rt.unload();
  world.click(save); world.enter(q); world.type(q, "x");
  assert.equal(rt.sent.length, sent, "none of the mod's code ran");
  await until(() => !world.byId("morse-v1"));
  assert.deepEqual(world.toolbar.arranged.map((x) => x.identifier || x.title || "field"), ["compose", "Archive", "field"]);
});

test("AppKit: the title bar's view goes too, and one already taken out is left alone", async () => {
  const { rt, world } = fakeAppKit();
  const v = rt.load();
  v.installView(spec({ elements: ELEMENTS }, "gone"));
  v.installView(spec({ elements: ELEMENTS }, "bar"));
  await Promise.all([rt.installed.get("gone").ready, rt.installed.get("bar").ready]);
  rt.installed.get("gone").cleanup();
  await v.__viewsSettled();
  assert.equal(world.accessories.length, 1);
  rt.unload();
  await until(() => world.accessories.length === 0);
});

// The script's end, with each of its steps failing once: the others are still taken.
for (const step of ["class_replaceMethod", "dispatch_semaphore_create", "dispatch_async_f", "dispatch_time", "dispatch_semaphore_wait", "performSelectorOnMainThread:withObject:waitUntilDone:"]) {
  test(`AppKit: when ${step} fails as the script ends, the rest is still done`, async () => {
    const { rt, world } = fakeAppKit();
    const v = rt.load();
    v.installView(spec({ anchor: { label: "Archive" }, place: "after", elements: ELEMENTS }));
    v.installView(spec({ elements: ELEMENTS }, "bar"));
    await Promise.all([rt.installed.get("v1").ready, rt.installed.get("bar").ready]);
    const save = world.byId("morse-v1-save"), q = world.byId("morse-v1-q"), sent = rt.sent.length;
    rt.failOnce(step);
    rt.unload();
    assert.equal(rt.fails, null, "it failed");
    if (step !== "class_replaceMethod") world.click(save); // that one's button only goes
    world.type(q, "x");
    assert.equal(rt.sent.length, sent, "none of the mod's code ran");
    await until(() => world.accessories.length === 0);
    if (!step.startsWith("perform")) await until(() => !world.byId("morse-v1"));
  });
}
