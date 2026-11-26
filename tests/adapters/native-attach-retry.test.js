// Frida's first attach to an ALREADY-RUNNING process can time out while it waits
// for the process to stop for thread injection: on some kernels and container
// runtimes the first PTRACE_INTERRUPT stalls ("Unexpectedly timed out while
// waiting for stop from process with PID …"), yet that attempt primes
// frida-agent so the very next attach succeeds in milliseconds. These unit tests
// pin the retry wrapper that turns that transient failure into a successful
// attach, without needing real Frida. The live wire is native-live.test.js /
// native-backend-live.test.js.

import { test } from "node:test";
import assert from "node:assert/strict";
import { attachWithRetry, transientAttach } from "../../src/adapters/native/session.js";

// A fake Frida device whose attach throws the given errors in order, then
// returns a session. Records every pid it was asked to attach.
function fakeDevice(script) {
  const calls = [];
  let i = 0;
  return {
    calls,
    async attach(pid) {
      calls.push(pid);
      const step = script[i++] ?? { ok: true };
      if (step.throw) throw step.throw;
      return step.session ?? { pid, ok: true };
    },
  };
}

const stopTimeout = () => new Error("Unexpectedly timed out while waiting for stop from process with PID 1234");

test("transientAttach matches only Frida's stop-timeout, not other errors", () => {
  assert.equal(transientAttach(stopTimeout()), true);
  assert.equal(transientAttach(new Error("timed out while attaching to 7")), true);
  assert.equal(transientAttach(new Error("Process not found")), false);
  assert.equal(transientAttach(new Error("access denied")), false);
  assert.equal(transientAttach(null), false);
});

test("attachWithRetry retries past a first stop-timeout and attaches on the next try", async () => {
  // Exactly the observed shape: one timeout, then success.
  const device = fakeDevice([{ throw: stopTimeout() }, { session: { pid: 42, marker: "ok" } }]);
  const slept = [];
  const session = await attachWithRetry(device, 42, { delayMs: 5, sleep: (ms) => { slept.push(ms); return Promise.resolve(); } });
  assert.equal(session.marker, "ok");
  assert.deepEqual(device.calls, [42, 42], "attached twice: the timeout then the success");
  assert.deepEqual(slept, [5], "paused once between the two attempts");
});

test("attachWithRetry gives up after the retry budget and throws the last transient error", async () => {
  const device = fakeDevice(Array.from({ length: 10 }, () => ({ throw: stopTimeout() })));
  await assert.rejects(
    attachWithRetry(device, 7, { retries: 3, delayMs: 0 }),
    /timed out while waiting for stop/,
  );
  assert.equal(device.calls.length, 4, "one initial try plus three retries");
});

test("attachWithRetry does NOT retry a non-transient error — it throws at once", async () => {
  const device = fakeDevice([{ throw: new Error("unable to access process 9 (permission denied)") }, { session: { ok: true } }]);
  await assert.rejects(attachWithRetry(device, 9, { delayMs: 0 }), /permission denied/);
  assert.equal(device.calls.length, 1, "a non-transient error is not retried");
});

test("attachWithRetry returns immediately when the first attach works", async () => {
  const device = fakeDevice([{ session: { pid: 1, first: true } }]);
  const session = await attachWithRetry(device, 1, { delayMs: 0 });
  assert.equal(session.first, true);
  assert.equal(device.calls.length, 1);
});
