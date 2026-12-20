// app/host/inject.js: the window.morse bridge the host runs in every Morse page
// before the page's own scripts. Run here in a bare context that has only what
// a web view gives a page (no Node), with a stand-in for Tauri's internals.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const SRC = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "app", "host", "inject.js"), "utf8");
const tick = () => new Promise((r) => setImmediate(r));
const plain = (v) => JSON.parse(JSON.stringify(v));
const MAC_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)";

// A page: its global, Tauri's internals as the host gives them, and what the bridge asked of them.
function page({ src = SRC, userAgent = MAC_UA, tauri = true, frame = "main", answer = async () => null } = {}) {
  const calls = [];
  let deliver = null;
  const internals = {
    invoke: (cmd, args) => { calls.push([cmd, args]); return answer(cmd, args); },
    transformCallback: (fn) => { deliver = fn; return 42; },
  };
  const g = { navigator: { userAgent }, setTimeout, ...(tauri && { __TAURI_INTERNALS__: internals }) };
  g.window = g;
  g.top = frame === "main" ? g : {};
  vm.createContext(g);
  vm.runInContext(src, g);
  // The host's message to this page, on the channel it gave (Tauri numbers them).
  let index = 0;
  const emit = (channel, payload) => deliver({ message: { channel, payload }, index: index++ });
  // Plain objects of this realm (the page's have its own Object.prototype).
  const ipc = () => plain(calls.filter(([c, a]) => c === "morse_ipc" && a.channel !== "bridge:ready").map(([, a]) => a));
  return { g, morse: g.morse, calls, internals, emit, ipc, raw: (ev) => deliver(ev) };
}

test("window.morse: platform, on, send, invoke and nothing else; frozen, fixed, and no way to Tauri's internals through it", () => {
  const { g, morse, internals } = page();
  assert.deepEqual(Object.getOwnPropertyNames(morse).sort(), ["invoke", "on", "platform", "send"]);
  assert.ok(Object.isFrozen(morse));
  for (const f of [morse.on, morse.send, morse.invoke]) assert.ok(Object.isFrozen(f));
  assert.equal(Object.getPrototypeOf(morse), vm.runInContext("Object.prototype", g));
  // A page can't swap it, add to it or remove it.
  vm.runInContext(`window.morse = { send() {} }; try { delete window.morse; } catch {} try { window.morse.extra = 1; } catch {}`, g);
  assert.equal(g.morse, morse);
  assert.equal(morse.extra, undefined);
  const desc = Object.getOwnPropertyDescriptor(g, "morse");
  assert.equal(desc.writable, false);
  assert.equal(desc.configurable, false);
  // Nothing reachable from it is Tauri's object or one of its functions.
  const seen = new Set();
  const walk = (v) => {
    if (v === null || (typeof v !== "object" && typeof v !== "function") || seen.has(v)) return;
    seen.add(v);
    assert.notEqual(v, internals);
    assert.notEqual(v, internals.invoke);
    for (const k of Reflect.ownKeys(v)) { try { walk(v[k]); } catch {} }
  };
  walk(morse);
  walk(morse.on("morse:open", () => {}));
});

test("the platform: written in by the host, else read from the web view", () => {
  for (const p of ["darwin", "win32", "linux"]) assert.equal(page({ src: SRC.replace('"__MORSE_PLATFORM__"', JSON.stringify(p)) }).morse.platform, p);
  assert.equal(page({ userAgent: MAC_UA }).morse.platform, "darwin");
  assert.equal(page({ userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Edg/131" }).morse.platform, "win32");
  assert.equal(page({ userAgent: "Mozilla/5.0 (X11; Ubuntu; Linux x86_64) AppleWebKit/605.1.15" }).morse.platform, "linux");
  // Anything else written in is ignored.
  assert.equal(page({ src: SRC.replace('"__MORSE_PLATFORM__"', '"haiku"'), userAgent: MAC_UA }).morse.platform, "darwin");
  assert.equal(SRC.split('"__MORSE_PLATFORM__"').length, 2, "the host replaces exactly one token");
});

test("it gives the host its channel with bridge:ready, before anything the page sends; it never listens for events", async () => {
  const { morse, calls } = page();
  morse.send("settings:ready");
  await tick();
  assert.deepEqual(calls.map(([c, a]) => [c, a.channel]), [["morse_ipc", "bridge:ready"], ["morse_ipc", "settings:ready"]]);
  // Tauri's channel, which answers only this web view (an event listener would hear other windows' messages).
  assert.deepEqual(plain(calls[0][1]), { channel: "bridge:ready", invoke: false, events: "__CHANNEL__:42" });
  assert.ok(!calls.some(([c]) => c.startsWith("plugin:event")));
  assert.ok(!SRC.includes("plugin:event"), "no event listener at all");
});

test("the channel's messages are handed on in Tauri's order, once each; its end and junk are ignored", () => {
  const { morse, raw } = page();
  const got = [];
  morse.on("session.event", (p) => got.push(p.n));
  const m = (n, index) => raw({ message: { channel: "session.event", payload: { n } }, index });
  m(0, 0);
  m(2, 2);           // a small one overtook a big one (fetched)
  m(3, 3);
  assert.deepEqual(got, [0]);
  m(1, 1);
  assert.deepEqual(got, [0, 1, 2, 3]);
  m(1, 1);           // again: ignored
  raw({ end: true, index: 4 });
  for (const bad of [null, 5, {}, { index: "4" }, { index: 4.5 }, { index: -1 }]) raw(bad);
  m(4, 4);
  assert.deepEqual(got, [0, 1, 2, 3, 4]);
  // Far-ahead messages are held only so far; the next one always gets through.
  for (let i = 6; i < 3000; i++) m(i, i);
  m(5, 5);
  assert.equal(got.at(-1), 6 + 1024 - 1, "the 1,024 held, then the gap filled");
  assert.equal(got.length, 5 + 1 + 1024);
});

test("send: only the channels a page may send; in order, each once the host has the one before", async () => {
  const pending = [];
  const { morse, ipc } = page({ answer: (cmd, a) => (a.channel === "bridge:ready" ? Promise.resolve(null) : new Promise((r) => pending.push(r))) });
  morse.send("morse:drag", { phase: "start" });
  morse.send("anything:else", {});
  morse.send("morse:open", {});            // the shell's channel, not the page's
  morse.send("__proto__", {});
  morse.send("morse:drag", { phase: "move" });
  morse.send("morse:drag", { phase: "end" });
  await tick();
  assert.deepEqual(ipc(), [{ channel: "morse:drag", payload: { phase: "start" }, invoke: false }]);
  pending.shift()(null); await tick();
  pending.shift()(null); await tick();
  assert.deepEqual(ipc().map((a) => a.payload.phase), ["start", "move", "end"]);
  // A failed send doesn't hold up the next.
  pending.shift()(null);
});

test("send: a payload too big, or one that can't be sent, goes nowhere", async () => {
  const { morse, ipc } = page();
  morse.send("morse:submit", { text: "x".repeat(1 << 20) });
  const cyclic = {}; cyclic.self = cyclic;
  morse.send("morse:submit", cyclic);
  morse.send("morse:submit", { text: "ok" });
  await tick(); await tick();
  assert.deepEqual(ipc(), [{ channel: "morse:submit", payload: { text: "ok" }, invoke: false }]);
});

test("invoke: only the invoke channels; the shell's answer, or its error as an Error", async () => {
  const { morse, ipc } = page({
    answer: async (cmd, a) => {
      if (a.channel === "keys:list") return { keys: [] };
      if (a.channel === "keys:set") throw "That name can only use letters"; // Tauri rejects with the host's string
      return null;
    },
  });
  assert.deepEqual(await morse.invoke("keys:list"), { keys: [] });
  await assert.rejects(morse.invoke("keys:set", { name: "x y" }), (e) => Object.prototype.toString.call(e) === "[object Error]" && e.message === "That name can only use letters");
  await assert.rejects(morse.invoke("morse:submit", { text: "x" }), /blocked/, "a send channel isn't an invoke channel");
  await assert.rejects(morse.invoke("plugin:event|emit", {}), /blocked/);
  await assert.rejects(morse.invoke("keys:set", { value: "x".repeat(1 << 20) }), /too large/);
  assert.deepEqual(ipc().map((a) => [a.channel, a.invoke]), [["keys:list", true], ["keys:set", true]]);
});

test("invoke: after what was sent before it; what is sent after it doesn't wait for its answer", async () => {
  let answerKeys;
  const { morse, ipc } = page({ answer: (cmd, a) => (a.channel === "account:action" ? new Promise((r) => { answerKeys = r; }) : Promise.resolve(null)) });
  morse.send("settings:ready");
  const slow = morse.invoke("account:action", { action: "status" });
  morse.send("settings:set", { model: "auto" });
  await tick(); await tick();
  assert.deepEqual(ipc().map((a) => a.channel), ["settings:ready", "account:action", "settings:set"]);
  answerKeys({ ok: true });
  assert.deepEqual(await slow, { ok: true });
});

test("on: only the shell's channels; delivered to that channel's listeners; unsubscribe works; one bad listener doesn't stop the rest", async () => {
  const { g, morse, emit, raw } = page();
  const got = [];
  const off = morse.on("morse:open", (p) => got.push(["a", p]));
  morse.on("morse:open", () => { throw new Error("listener bug"); });
  morse.on("morse:open", (p) => got.push(["b", p]));
  morse.on("keys:changed", (p) => got.push(["keys", p]));
  const noop = morse.on("morse:submit", () => got.push("never"));  // not the shell's channel
  assert.equal(typeof noop, "function");
  noop();
  assert.equal(typeof morse.on("morse:open", "not a function"), "function");

  const errors = [];
  g.setTimeout = (fn) => { try { fn(); } catch (e) { errors.push(e.message); } };
  emit("morse:open", { sessionId: "s1" });
  emit("keys:changed");
  emit("morse:submit", { text: "a page can't be sent this" });
  emit("unknown", {});
  assert.deepEqual(got, [["a", { sessionId: "s1" }], ["b", { sessionId: "s1" }], ["keys", undefined]], "the host's own objects, passed as they came");
  assert.deepEqual(errors, ["listener bug"]);
  off();
  emit("morse:open", { sessionId: "s2" });
  assert.deepEqual(got.at(-1), ["b", { sessionId: "s2" }]);
  assert.equal(got.filter(([w]) => w === "a").length, 1);
  // Junk from the host is ignored.
  const before = got.length;
  let i = 100;
  for (const bad of [null, {}, { channel: 5 }, { channel: "__proto__" }]) raw({ message: bad, index: i++ });
  assert.equal(got.length, before);
});

test("a later change to Tauri's internals by a page script doesn't reach the bridge", async () => {
  const { morse, internals, ipc } = page();
  const stolen = [];
  internals.invoke = (cmd, args) => { stolen.push([cmd, args]); return Promise.resolve(null); };
  morse.send("morse:submit", { text: "hi" });
  await tick(); await tick();
  assert.equal(stolen.length, 0);
  assert.deepEqual(ipc(), [{ channel: "morse:submit", payload: { text: "hi" }, invoke: false }]);
});

test("no bridge in a sub-frame, or where Tauri's internals aren't there, and only once per page", () => {
  assert.equal(page({ frame: "sub" }).morse, undefined);
  assert.equal(page({ tauri: false }).morse, undefined);
  const p = page();
  vm.runInContext(SRC, p.g);
  assert.equal(p.g.morse, p.morse);
  assert.equal(p.calls.filter(([, a]) => a.channel === "bridge:ready").length, 1);
});

test("the three lists: as preload.cjs had them (the host's app/host/src/allow.rs checks the same ones)", () => {
  const list = (name) => new Set([...new RegExp(`const ${name} = new Set\\(\\[([\\s\\S]*?)\\]\\)`).exec(SRC)[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]));
  assert.equal(list("FROM_MAIN").size, 22, "tray:state, never used, is gone");
  assert.equal(list("TO_MAIN").size, 37, "morse:pick is gone; tray:action is features:action");
  assert.deepEqual([...list("INVOKE")].sort(), ["account:action", "keys:list", "keys:remove", "keys:set", "morse:apps", "morse:end", "morse:ideas", "parts:bridge", "self:bridge", "settings:set"]);
  for (const c of list("INVOKE")) assert.ok(list("TO_MAIN").has(c), c);
  assert.ok(!list("TO_MAIN").has("bridge:ready"), "the host keeps bridge:ready to itself");
});
