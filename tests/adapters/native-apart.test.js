// On a Mac, Morse stays away from a process for 1.5 s after it was last in it (src/adapters/native/apart.js).
// With a real app: native-view-unload-live.test.js.

import "../helpers/home.js";
import { test as every } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { rememberProcess } from "../../src/shared/signal.js";
import { apart, left } from "../../src/adapters/native/apart.js";
import { NativeFridaSession } from "../../src/adapters/native/session.js";

const test = (name, fn) => every(name, { skip: process.platform !== "darwin" && "a Mac only" }, fn);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const took = async (fn) => { const t = performance.now(); await fn(); return { ms: performance.now() - t }; };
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
  between(await took(() => assert.rejects(apart(51, { ms: 300 }), /isn't answering/)), 300, 1000);
});

test("a session whose script takes longer to end than detach() waits is waited for", async () => {
  const s = new NativeFridaSession({ pid: 61 }, { answerMs: 500 });
  s.script = { exports: { detach: async () => {} }, unload: () => sleep(900) };
  s.session = { detach: async () => {} };
  const at = performance.now();
  await s.detach();
  assert.ok(performance.now() - at < 800, "detach() itself doesn't wait that long");
  await apart(61);
  between({ ms: performance.now() - at }, 2300, 3600);
});

for (const platform of ["win32", "linux"]) every(`${platform}: Morse goes in at once, also right after it left and right after it started`, async () => {
  left(71, [new Promise(() => {})], { platform });
  between(await took(() => apart(71, { platform })), 0, 100);
  const url = new URL("../../src/adapters/native/apart.js", import.meta.url).href;
  const waited = Number(execFileSync(process.execPath, ["--input-type=module", "-e", `
    import { apart } from ${JSON.stringify(url)};
    const t = process.uptime(); await apart(72, { platform: ${JSON.stringify(platform)} }); console.log(process.uptime() - t);`], { encoding: "utf8" }));
  assert.ok(waited < 0.1, `waited ${waited} s`);
});

test("on a Mac the same moment is waited for", async () => {
  left(73);
  between(await took(() => apart(73)), 1200, 2300);
});

test("an app that quit in the wait, and whose number another program has, is not gone into; without a wait nobody asks", async () => {
  let asked = 0, began = 1000;
  const remember = (pid) => { asked++; return rememberProcess(pid, { started: async () => began }); };
  await apart(81, { remember });
  assert.equal(asked, 0, "nothing to wait for");
  left(81);
  await apart(81, { remember });
  assert.equal(asked, 1, "the same app");
  left(81);
  const going = apart(81, { remember });
  await sleep(300);
  began = 2000;
  await assert.rejects(going, /quit before/);
});

test("a real program that waits is told apart by when it started", async () => {
  left(process.pid);
  await apart(process.pid);
});

test("an app that is frozen as Morse leaves it: leaving ends, and nobody goes in meanwhile or after, until it has answered", async () => {
  let answer;
  const s = new NativeFridaSession({ pid: 62 }, { answerMs: 500 });
  s.script = { exports: { detach: () => new Promise(() => {}) }, unload: () => new Promise((r) => { answer = r; }) };
  s.session = { detach: async () => {} };
  const at = performance.now(), leaving = s.detach();
  await assert.rejects(apart(62, { ms: 200 }), /isn't answering/, "before the first wait is over");
  await leaving;
  assert.ok(performance.now() - at < 1500, "leaving hangs with the app");
  await assert.rejects(apart(62, { ms: 200 }), /isn't answering/, "it still hasn't said that Morse is out");
  answer();
  await apart(62);
});

test("the native adapter loads, each file of it", async () => {
  const dir = new URL("../../src/adapters/native/", import.meta.url);
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".js"))) await import(new URL(file, dir).href);
  const native = await import(new URL("index.js", dir).href);
  assert.deepEqual([typeof native.probe, typeof native.attach], ["function", "function"]);
});
