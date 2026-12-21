// Morse's bar gets out of the way before anything is typed or clicked in an app
// (src/service/aside.js), and the service asks the Morse app to do it.
import "../helpers/home.js";
import test from "node:test";
import assert from "node:assert/strict";
import { createAttachments } from "../../src/service/attach.js";
import osAdapter from "../../src/adapters/os/index.js";
import { JXA_BOUNDS } from "../../src/adapters/ui/ax.js";
import { createAside } from "../../src/service/aside.js";
import { createClient } from "../../src/service/client.js";
import { startTestService } from "./helper.js";
import { hands } from "./fakes.js";

test("the keys go once the bar has answered, and the bar is told when they are done", async () => {
  const said = [];
  const aside = createAside({ emit: (m, p) => { said.push([m, p.on, p.what]); if (p.on) setTimeout(() => { said.push("ready"); aside.ready(p.id); }, 20); return true; } });
  assert.equal(await aside.during("keys", async () => { said.push("typed"); return 7; }), 7);
  assert.deepEqual(said, [["bar.aside", true, "keys"], "ready", "typed", ["bar.aside", false, undefined]]);
});

test("no Morse app open: nothing to wait for", async () => {
  const aside = createAside({ emit: () => false, waitMs: 60_000 });
  assert.equal(await aside.during("click", async () => "clicked"), "clicked");
});

test("a bar that doesn't answer: nothing is typed, and the reason says so", async () => {
  const said = [];
  let typed = false;
  const aside = createAside({ emit: (_m, p) => { said.push(p.on); return true; }, waitMs: 20 });
  await assert.rejects(aside.during("keys", async () => { typed = true; }), /nothing was typed or clicked/);
  assert.equal(typed, false);
  assert.deepEqual(said, [true, false], "it is let go all the same");
});

test("the typing fails: the bar is still told it's over; two at once each wait for their own answer", async () => {
  const on = [], off = [];
  const aside = createAside({ emit: (_m, p) => { (p.on ? on : off).push(p.id); return true; } });
  const a = aside.during("keys", async () => { throw new Error("no such element"); });
  const b = aside.during("click", async () => "b");
  assert.equal(new Set(on).size, 2);
  assert.equal(aside.ready("someone else's"), false);
  assert.equal(aside.ready(on[1]), true);
  assert.equal(await b, "b");
  assert.deepEqual(off, [on[1]]);
  aside.ready(on[0]);
  await assert.rejects(a, /no such element/);
  assert.deepEqual(off, [on[1], on[0]]);
});

test("over the socket: only the Morse app is asked, and the agent's key waits for it", async (t) => {
  const { client, sock, stop } = await startTestService();
  const bar = createClient({ socketPath: sock });
  t.after(async () => { hands.does = null; bar.close(); await stop(); });
  await bar.open();
  await bar.call("subscribe", { showsNotes: true });
  const order = [], cli = [];
  client.on((m) => { if (m === "bar.aside") cli.push(m); });
  const done = new Promise((resolve) => bar.on(async (m, p) => {
    if (m === "bar.aside" && p.on) { order.push(`aside for ${p.what}`); await new Promise((r) => setTimeout(r, 30)); order.push("ready"); await bar.call("bar.ready", { id: p.id }); }
    else if (m === "bar.aside") order.push("over");
    else if (m === "session.event" && ["done", "error"].includes(p.event.type)) resolve(p.event);
  }));
  hands.does = (a) => order.push(`${a.kind} ${a.value}`);
  const { sessionId } = await client.call("session.open", {});
  await client.call("session.request", { sessionId, text: "Hide the sidebar and press return" });
  assert.equal((await done).type, "done");
  assert.deepEqual(order, ["aside for keys", "ready", "key Return", "over"]);
  assert.deepEqual(cli, [], "a command line that listens has no bar");
});

test("the adapters that press an app's controls both get it; a blind click through the os surface waits for the bar too", async () => {
  const got = {};
  const adapter = (name) => ({ async attach(_t, opts) { got[name] = opts; return { on() {}, async detach() {} }; } });
  const aside = () => {};
  const pool = createAttachments({ comp: { adapters: { get: adapter } }, aside });
  for (const name of ["ui", "os", "web"]) await pool.acquire({ id: "a", pid: 1 }, name);
  assert.deepEqual(got, { ui: { aside }, os: { aside }, web: undefined });

  const order = [];
  const session = await osAdapter.attach({ name: "Calc", pid: 7, platform: "darwin" }, {
    platform: "darwin", axRun: async (_f, a) => {
      if (a[3] === JXA_BOUNDS) return JSON.stringify({ x: 0, y: 0, w: 400, h: 300 });
      if (!a.at(-1).includes("CGEventPost")) return null;
      order.push("click"); return "ok";
    },
    aside: async (what, fn) => { order.push(`aside ${what}`); return fn(); },
  });
  await session.apply({ kind: "os", surface: "ui-action", verb: "click", args: { position: { x: 5, y: 6 } } });
  assert.deepEqual(order, ["aside click", "click"]);
});
