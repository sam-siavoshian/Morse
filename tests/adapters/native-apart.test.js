// Morse stays away from a process for 1.5 s after it was last in it (src/adapters/native/apart.js).
// With a real app: native-view-unload-live.test.js.

import "../helpers/home.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { apart, left } from "../../src/adapters/native/apart.js";
import { NativeFridaSession } from "../../src/adapters/native/session.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const took = async (fn) => { const t = performance.now(), is = await fn(); return { is, ms: performance.now() - t }; };
const between = ({ ms }, from, to) => assert.ok(ms >= from && ms < to, `${Math.round(ms)} ms, not ${from} to ${to}`);

test("a Morse that has just started stays away until it is 1.5 s old, and only then", () => {
  const file = fileURLToPath(new URL("../../src/adapters/native/apart.js", import.meta.url));
  const out = execFileSync(process.execPath, ["--input-type=module", "-e", `
    import { apart } from ${JSON.stringify(new URL(`file://${file}`).href)};
    await Promise.all([apart(11), apart(12)]);
    const age = process.uptime(); await apart(13);
    console.log(JSON.stringify([age, process.uptime() - age]));`], { encoding: "utf8" });
  const [age, next] = JSON.parse(out);
  assert.ok(age >= 1.5 && age < 2.5, `went in at ${age} s`);
  assert.ok(next < 0.2, `waited again, ${next} s`);
});

test("1.5 s after the last session there ended, and not at all for another app", async () => {
  await apart(21);
  left(21);
  between(await took(() => apart(22)), 0, 200);
  between(await took(() => apart(21)), 1200, 2300);
  between(await took(() => apart(21)), 0, 200);
});

test("the wait starts when the session's end is reported, and one that fails has ended too", async () => {
  left(31, [sleep(700), Promise.reject(new Error("gone")), undefined]);
  between(await took(() => apart(31)), 2000, 3200);
});

test("a session that ends while someone waits is waited for as well", async () => {
  left(41);
  const waiting = took(() => apart(41));
  await sleep(1000);
  left(41);
  between(await waiting, 2300, 3400);
});

test("an app that never reports the end is not gone into", async () => {
  left(51, [new Promise(() => {})]);
  const r = await took(() => apart(51, { ms: 300 }));
  assert.equal(r.is, false);
  between(r, 300, 1000);
});

test("a session whose script takes longer to end than detach() waits is waited for", async () => {
  const s = new NativeFridaSession({ pid: 61 }, { answerMs: 500 });
  s.script = { exports: { detach: async () => {} }, unload: () => sleep(900) };
  s.session = { detach: async () => {} };
  const at = performance.now();
  await s.detach();
  assert.ok(performance.now() - at < 800, "detach() itself doesn't wait that long");
  assert.equal(await apart(61), true);
  between({ ms: performance.now() - at }, 2300, 3600);
});
