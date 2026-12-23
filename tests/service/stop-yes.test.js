// A yes counts only while the request that asked goes on. Stop pressed in the same moment, on either
// side of the yes (both in one piece from the bar), and nothing the card was about is done: the app
// isn't reopened, no copy of it is made, nothing reaches another app. Commands and files: stop-card.test.js.
import { startTestService, collect, waitUntil } from "./helper.js";
import test from "node:test";
import assert from "node:assert/strict";
import { connectAuthed } from "../../src/service/transport.js";
import { fakeTarget, reply, tool, say } from "./fakes.js";

const ms = (n) => new Promise((r) => setTimeout(r, n));

async function start(t, fakes) {
  const s = await startTestService({ autonomy: "ask", fakes });
  t.after(s.stop);
  const { sessionId } = await s.client.call("session.open", {}), c = collect(s.client, sessionId);
  const wire = await connectAuthed(s.sock);
  t.after(() => wire.destroy());
  wire.on("error", () => {});
  let id = 0, heard = "";
  wire.on("data", (d) => { heard += d; });
  const answered = () => heard.split("\n").slice(0, -1).map((l) => JSON.parse(l)).filter((m) => m.id != null).length;
  // In one piece, and both are answered: a message the service never read would prove nothing.
  const atOnce = async (...calls) => {
    wire.write(calls.map(([method, params]) => `${JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params: { sessionId, ...params } })}\n`).join(""));
    await waitUntil(() => answered() === calls.length, 8000, "both are answered");
  };
  const ask = (text = "hide the sidebar") => s.client.call("session.request", { sessionId, text });
  const answer = (card) => s.client.call("session.answer", { sessionId, id: card.id, grant: true });
  return { s, c, sessionId, atOnce, ask, answer, session: () => s.service.sessions.get(sessionId) };
}

const chrome = () => Object.assign(fakeTarget({ name: "Google Chrome", kind: "browser" }), { signing: { signed: true, hardened: true, getTaskAllow: false, sip: false } });
const other = () => fakeTarget({ id: "app:slack", name: "Slack", pid: 5151 });
// What each card is about: the app it needs, and what was done with the yes.
const CARDS = {
  "to reopen the app": () => ({
    fakes: { webNeedsRelaunch: true, script: ({ step }) => (step === 0 ? reply(tool("mod_preview", { parts: [{ kind: "web", css: "b{}" }] })) : say("Done.")) },
    done: ({ s }) => s.composition.targets._calls.relaunch.length,
  }),
  "to reopen it as a copy": () => {
    let copies = 0;
    return {
      fakes: { targets: [chrome()], nativeMac: true, script: ({ step }) => (step === 0 ? reply(tool("native_inspect", { what: "modules" })) : say("Done.")),
        shadow: async () => { copies++; return { ok: true, shadowExe: "/tmp/copy/Chrome", shadowBundle: "/tmp/copy" }; } },
      done: ({ s }) => copies + s.composition.targets._calls.relaunch.length,
    };
  },
  "to change another app too": () => ({
    fakes: { targets: [fakeTarget(), other()], script: ({ step }) => (step === 0 ? reply(tool("mod_preview", { parts: [{ kind: "web", css: "b{}" }, { kind: "web", css: "i{}", targetKey: "slack" }], targets: [{ key: "slack", name: "Slack" }] })) : say("Done.")) },
    done: ({ s }) => s.composition.adapters._page("app:slack").length,
  }),
};

for (const [what, make] of Object.entries(CARDS)) {
  test(`a card ${what}, and a yes that nobody stops: it is done`, async (t) => {
    const card = make(), x = await start(t, card.fakes);
    await x.ask();
    await x.answer(await x.c.waitFor("permission"));
    await x.c.waitFor("done");
    assert.ok(card.done(x) > 0);
  });
  for (const order of ["right before the yes", "right behind it"]) {
    test(`a card ${what}, and Stop ${order}: it isn't done`, async (t) => {
      const card = make(), x = await start(t, card.fakes);
      await x.ask();
      const { id } = await x.c.waitFor("permission");
      const both = [["session.cancel", {}], ["session.answer", { id, grant: true }]];
      await x.atOnce(...(order === "right behind it" ? both.reverse() : both));
      await x.c.waitFor("cancelled");
      await ms(300);
      assert.equal(card.done(x), 0);
      assert.equal(x.c.byType("permission").length, 1);
    });
  }
}

// What the person sees of a Stop on a card: the usual "stopped" and nothing else. And it isn't a no:
// the next request asks again.
const WAITING = {
  "to reopen the app": CARDS["to reopen the app"]().fakes,
  "to use the app's buttons (Accessibility)": { uiAccessibility: "off" },
  "about what a feature may use": {},
};
for (const [what, fakes] of Object.entries(WAITING)) {
  test(`Stop while a card asks ${what}: stopped, no error, and the next request asks again`, async (t) => {
    const lost = [], heard = (e) => lost.push(e);
    process.on("unhandledRejection", heard);
    t.after(() => process.off("unhandledRejection", heard));
    const x = await start(t, fakes), text = what.startsWith("about") ? "add the weather" : "add a tea timer";
    for (let n = 1; n <= 2; n++) {
      await x.ask(text);
      await waitUntil(() => x.c.byType("permission").length === n, 8000, `card ${n}`);
      await x.s.client.call("session.cancel", { sessionId: x.sessionId });
      await waitUntil(() => x.c.byType("cancelled").length === n, 8000, "stopped");
      await ms(300);
      assert.equal(x.c.types().at(-1), "cancelled");
    }
    assert.deepEqual([x.c.byType("error"), x.c.byType("done"), lost], [[], [], []]);
  });
}

test("a run that takes long to stop leaves the next request's card alone", async (t) => {
  const x = await start(t, { script: () => reply(tool("host_run", { command: "true" })) });
  await x.ask();
  await x.c.waitFor("permission");
  const { agent } = x.session(), { cancel } = agent;
  let ended;
  const slow = new Promise((r) => { ended = r; });
  agent.cancel = async () => { await cancel?.call(agent); await slow; };
  void x.s.client.call("session.cancel", { sessionId: x.sessionId }).catch(() => {});
  await ms(50);
  await x.ask("and now the header"); // goes ahead after its 5 s
  await waitUntil(() => x.c.byType("permission").length === 2, 12_000, "the next one's card");
  ended();
  await ms(100);
  assert.deepEqual(await x.answer(x.c.byType("permission")[1]), { ok: true });
});
