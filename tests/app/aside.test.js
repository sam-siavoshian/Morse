// The bar's half of stepping aside (app/aside.js): without the keyboard while
// Morse types in the app under it, clicks through it while Morse clicks, and
// everything back afterwards.
import test from "node:test";
import assert from "node:assert/strict";
import { createBarAside } from "../../app/aside.js";

const tick = (ms) => new Promise((r) => setTimeout(r, ms));
function setup(opts = {}) {
  const did = [];
  const win = {
    focused: true, visible: true, gone: false, can: true,
    isDestroyed: () => win.gone, isVisible: () => win.visible, isFocused: () => win.focused,
    setFocusable(on) { win.can = on; if (!on) win.focused = false; did.push(on ? "can focus" : "can't focus"); },
    focus() { win.focused = win.can; did.push("focus"); },
    async syncState() { did.push("sync"); },
  };
  const front = { pid: 7 };
  const aside = createBarAside({ bar: () => win, frontmost: async () => front, setClickThrough: (_w, on) => { win.through = on; }, platform: "darwin", backMs: 40, maxMs: 200, ...opts });
  return { win, front, aside, did };
}

test("keys: the keyboard goes at once and comes back a moment after the last of them", async () => {
  const { win, aside, did } = setup();
  await aside.start("a", "keys");
  assert.equal(win.focused, false);
  assert.deepEqual(did, ["can't focus", "sync"], "answered only once the host has done it");
  aside.end("a");
  await tick(15);
  await aside.start("b", "keys"); // the next key, soon after
  aside.end("b");
  await tick(25);
  assert.equal(win.focused, false, "not between one key and the next");
  await tick(50);
  assert.equal(win.focused, true);
  assert.equal(did.filter((x) => x === "focus").length, 1);
});

test("keys leave the pointer alone, so Stop can still be pressed; a click passes through only while it lasts", async () => {
  const { win, aside } = setup();
  aside.interactive(true);
  await aside.start("k", "keys");
  assert.equal(win.through, false);
  await aside.start("c", "click");
  assert.equal(win.through, true);
  aside.interactive(true); // the page says so again as the pointer moves
  assert.equal(win.through, true);
  aside.end("c");
  assert.equal(win.through, false, "back at once");
  aside.interactive(false);
  assert.equal(win.through, true);
});

test("the keyboard isn't taken when the bar didn't have it, the person is in another app, or the bar was put away", async () => {
  const cases = {
    "didn't have it": { before: (x) => { x.win.focused = false; } },
    "another app": { during: (x) => { x.front.pid = 8; } },
    "put away": { during: (x) => { x.win.visible = false; } },
  };
  for (const [name, { before, during }] of Object.entries(cases)) {
    const x = setup();
    before?.(x);
    await x.aside.start("a", "keys");
    during?.(x);
    x.aside.end("a");
    await tick(70);
    assert.equal(x.did.includes("focus"), false, name);
    assert.equal(x.win.can, true, `${name}: it can have the keyboard again all the same`);
  }
});

test("the person opens the bar once the keys are through: it can have the keyboard now, and nothing takes it later", async () => {
  const { win, aside, did } = setup();
  await aside.start("a", "keys");
  aside.end("a");
  assert.equal(aside.release(), true, "it had the keyboard before");
  assert.equal(win.can, true);
  await tick(70);
  assert.equal(did.includes("focus"), false, "the caller does that");
  assert.equal(aside.release(), false);
});

test("the person opens the bar while keys are still going to the app: it gets the keyboard when they are through, not before", async () => {
  const { win, front, aside } = setup();
  win.focused = false;
  await aside.start("a", "keys");
  await aside.start("b", "keys");
  assert.equal(aside.release(), false);
  win.focus(); // what the caller does next
  assert.equal(win.focused, false, "a Return on its way can't reach Keep");
  aside.end("a");
  win.focus();
  assert.equal(win.focused, false);
  front.pid = 8; // wherever they are now: they asked for it
  aside.end("b");
  assert.equal(win.focused, true, "at once");
});

test("the service goes away mid-action: everything is the bar's again", async () => {
  const { win, aside } = setup();
  aside.interactive(true);
  await aside.start("a", "keys");
  await aside.start("b", "click");
  aside.reset();
  assert.equal(win.can, true);
  assert.equal(win.through, false);
});

test("an action that never ends doesn't leave the bar without keyboard and pointer", async () => {
  const { win, aside } = setup({ maxMs: 50 });
  aside.interactive(true);
  await aside.start("a", "keys");
  await aside.start("b", "click");
  await tick(90);
  assert.equal(win.focused, true);
  assert.equal(win.through, false);
});

test("Windows and Linux: nothing to do, answered at once; no bar yet: the same", async () => {
  for (const platform of ["win32", "linux"]) {
    const { win, aside, did } = setup({ platform });
    await aside.start("a", "keys"); aside.end("a");
    assert.deepEqual(did, []);
    assert.equal(win.focused, true);
  }
  const none = createBarAside({ bar: () => null, frontmost: async () => null, setClickThrough() { throw new Error("no window"); }, platform: "darwin" });
  await none.start("a", "click"); none.end("a"); none.interactive(true);
  assert.equal(none.release(), false);
});
