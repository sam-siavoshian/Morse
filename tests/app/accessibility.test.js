// app/accessibility.js: macOS's Accessibility permission as the shell sees
// it. Allow asks once (Morse shows up in System Settings' list, which opens),
// then checks until the person turns it on, gives up after a while, and stops
// when told. The clock and the waits are the test's, so nothing sleeps.
import test from "node:test";
import assert from "node:assert/strict";
import { createAccessibility, WAIT_EVERY_MS, WAIT_FOR_MS, REASK_MS } from "../../app/accessibility.js";

// A host whose answer the test sets; it records each check (ask: true or false).
function fakeHost(on = false) {
  const h = { on, checks: [], fail: false };
  h.check = async (ask) => { h.checks.push(ask); if (h.fail) throw new Error("the host went away"); return h.on; };
  return h;
}
// A clock that moves only when the shell waits.
function fakeClock() {
  const c = { t: 0, waits: 0 };
  c.now = () => c.t;
  c.sleep = async (ms) => { c.waits++; c.t += ms; await new Promise((r) => setImmediate(r)); };
  return c;
}

test("refresh says on or off, and only says a change once", async () => {
  const h = fakeHost(false);
  const seen = [];
  const ax = createAccessibility({ check: h.check, onChange: (s) => seen.push(s) });
  assert.equal(ax.state, null, "not asked yet");
  assert.equal(await ax.refresh(), "off");
  assert.equal(await ax.refresh(), "off");
  h.on = true;
  assert.equal(await ax.refresh(), "on");
  assert.deepEqual(seen, ["off", "on"]);
  assert.deepEqual(h.checks, [false, false, false], "refresh never asks macOS to show anything");
});

test("a host that can't answer counts as off: nothing is taken as allowed", async () => {
  const h = fakeHost(true);
  h.fail = true;
  const ax = createAccessibility({ check: h.check });
  assert.equal(await ax.refresh(), "off");
  const bad = createAccessibility({ check: async () => "yes" });
  assert.equal(await bad.refresh(), "off", "only a real true is on");
});

test("allow asks once, waits while the person turns it on, then it's on", async () => {
  const h = fakeHost(false);
  const c = fakeClock();
  const seen = [];
  const ax = createAccessibility({ check: h.check, onChange: (s) => seen.push(s), now: c.now, sleep: c.sleep });
  const p = ax.allow();
  assert.equal(ax.state, "waiting");
  while (c.waits < 3) await new Promise((r) => setImmediate(r));
  h.on = true; // the person flips the switch in System Settings
  assert.equal(await p, true);
  assert.equal(ax.state, "on");
  assert.deepEqual(seen, ["waiting", "on"]);
  assert.equal(h.checks[0], true, "the first check asks macOS to add Morse to its list and open it");
  assert.ok(h.checks.slice(1).every((a) => a === false), "the checks after it don't ask again");
});

test("already on: allow is done at once, with no wait", async () => {
  const h = fakeHost(true);
  const c = fakeClock();
  const ax = createAccessibility({ check: h.check, now: c.now, sleep: c.sleep });
  assert.equal(await ax.allow(), true);
  assert.equal(c.waits, 0);
  assert.equal(ax.state, "on");
});

test("allow again while waiting opens the list again (not on a double click) and joins the same wait", async () => {
  const h = fakeHost(false);
  const c = fakeClock();
  const ax = createAccessibility({ check: h.check, now: c.now, sleep: c.sleep });
  const a = ax.allow();
  const b = ax.allow();
  assert.equal(a, b, "one wait, not two");
  await new Promise((r) => setImmediate(r));
  assert.equal(h.checks.filter((x) => x === true).length, 1, "a second Allow at once doesn't open the list twice");
  while (c.t < REASK_MS) await new Promise((r) => setImmediate(r));
  assert.equal(ax.allow(), a);
  await new Promise((r) => setImmediate(r));
  assert.equal(h.checks.filter((x) => x === true).length, 2, "later, Allow again opens the list again (the person closed it)");
  assert.equal(await ax.refresh(), "waiting", "refresh while waiting leaves the wait to answer");
  h.on = true;
  assert.equal(await a, true);
});

test("the wait gives up after WAIT_FOR_MS, checking every WAIT_EVERY_MS, and says off", async () => {
  const h = fakeHost(false);
  const c = fakeClock();
  const ax = createAccessibility({ check: h.check, now: c.now, sleep: c.sleep });
  assert.equal(await ax.allow(), false);
  assert.equal(ax.state, "off");
  assert.equal(c.waits, WAIT_FOR_MS / WAIT_EVERY_MS, "one check a second, for ten minutes");
  assert.equal(WAIT_FOR_MS, 10 * 60 * 1000);
});

test("stop ends the wait (Not now): the wait answers false and checks no more", async () => {
  const h = fakeHost(false);
  const c = fakeClock();
  const ax = createAccessibility({ check: h.check, now: c.now, sleep: c.sleep });
  const p = ax.allow();
  while (c.waits < 2) await new Promise((r) => setImmediate(r));
  ax.stop();
  assert.equal(ax.state, "off");
  h.on = true; // turned on after Not now: this wait doesn't claim it
  assert.equal(await p, false);
  const after = h.checks.length;
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(h.checks.length, after, "no checks after stop");
  ax.stop(); // nothing to stop: no change
  assert.equal(ax.state, "off");
  // A new Allow after stop starts its own wait.
  assert.equal(await ax.allow(), true);
});
