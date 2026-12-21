// The script that sends keys to a Mac app (src/adapters/ui/ax.js), run against a
// mock of System Events. Morse's bar is a panel: it can hold the keyboard while
// the app is the one in front, so "the app is in front" doesn't mean the keys go
// to it. The script looks at who has the keyboard, and sends nothing while the
// bar does: a Return there presses Keep.
import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { performAction } from "../../src/adapters/ui/ax.js";

const APP = 7, MORSE = 99;

// barWindow(looks): the subrole of the window Morse has the keyboard in at that look, or null.
async function press(action, barWindow) {
  let looks = 0;
  const typed = [];
  const attributes = (o) => ({ byName: (n) => ({ value: () => { const v = o[n]; if (v === undefined) throw new Error(`no ${n}`); return typeof v === "function" ? v() : v; } }) });
  const window = (subrole) => ({ subrole: () => subrole });
  const procs = {
    // Setting it brings the app to the front, where it already is.
    [APP]: { get frontmost() { return () => true; }, set frontmost(_on) {}, windows: () => [{ uiElements: () => [] }], attributes: attributes({ AXFocusedUIElement: null }) },
    [MORSE]: { frontmost: () => false, windows: () => [], attributes: attributes({ AXFocusedWindow: () => { const s = barWindow(looks++); return s ? window(s) : null; } }) },
  };
  const events = {
    applicationProcesses: { whose: ({ unixId }) => (procs[unixId] ? [procs[unixId]] : []) },
    keystroke: (c) => typed.push(c), keyCode: (c) => typed.push(c),
  };
  const run = async (f, a) => {
    assert.equal(f, "osascript");
    const context = vm.createContext({ Application: () => events, delay() {} });
    vm.runInContext(a[3], context);
    return context.run(a.slice(4));
  };
  const before = process.env.MORSE_HOST_PID;
  process.env.MORSE_HOST_PID = String(MORSE);
  try { return { r: await performAction({ pid: APP }, action, { platform: "darwin", run }), typed }; }
  finally { if (before === undefined) delete process.env.MORSE_HOST_PID; else process.env.MORSE_HOST_PID = before; }
}

test("the bar has the keyboard and keeps it: nothing is typed, and the reason says why", async () => {
  for (const action of [{ kind: "key", value: "Return" }, { kind: "type", value: "hello" }]) {
    const { r, typed } = await press(action, () => "AXSystemDialog");
    assert.deepEqual(typed, []);
    assert.equal(r.ok, false);
    assert.match(r.reason, /bar still had the keyboard; nothing was typed/);
  }
});

test("the bar lets go a moment later: the keys go to the app", async () => {
  const { r, typed } = await press({ kind: "key", value: "Return" }, (n) => (n < 3 ? "AXSystemDialog" : null));
  assert.equal(r.ok, true);
  assert.deepEqual(typed, [36]);
});

test("the bar is closed, or only the ordinary Morse window is open behind the app: the keys go", async () => {
  for (const subrole of [null, "AXStandardWindow"]) {
    const { r, typed } = await press({ kind: "type", value: "hello" }, () => subrole);
    assert.equal(r.ok, true);
    assert.deepEqual(typed, ["hello"]);
  }
});
