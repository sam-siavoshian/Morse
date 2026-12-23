// Stop or Undo while Morse waits for a yes on a card: what the card was about isn't done any more,
// also when the yes comes in the same moment (both messages in one piece from the bar), or was on its way.
import { startTestService, collect, waitUntil } from "./helper.js";
import { tempDir } from "../helpers/home.js";
import { connectAuthed } from "../../src/service/transport.js";
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { reply, tool, say } from "./fakes.js";

const ms = (n) => new Promise((r) => setTimeout(r, n));
const PRESSES = { "session.cancel": "cancelled", "session.undo": "reverted" };

// A request that shows a change, and then asks to do something on the computer. asks: the calls to the service
// that follow are sent as one piece, as they arrive when both are pressed while it is busy for a moment.
async function asked(t, what, { autonomy = "ask" } = {}) {
  const file = path.join(tempDir("morse-stop-card-"), "list.txt");
  writeFileSync(file, "before");
  const act = what === "write" ? tool("host_write", { path: file, content: "after" }) : tool("host_run", { command: `echo after > '${file}'` });
  let tried = () => {};
  const s = await startTestService({ autonomy, fakes: { script: ({ step }) => {
    if (step === 0) return reply(tool("mod_preview", { parts: [{ kind: "web", css: "b{}" }] }));
    if (step === 1) { tried(); return reply(act); }
    return say("Done.");
  } } });
  t.after(s.stop);
  const { sessionId } = await s.client.call("session.open", {}), c = collect(s.client, sessionId);
  const wire = await connectAuthed(s.sock);
  t.after(() => wire.destroy());
  let heard = "";
  wire.on("error", () => {}).on("data", (d) => { heard += d; });
  const atOnce = async (...calls) => {
    wire.write(calls.map(([method, params], id) => `${JSON.stringify({ jsonrpc: "2.0", id, method, params: { sessionId, ...params } })}\n`).join(""));
    const answers = () => heard.split("\n").slice(0, -1).map((l) => JSON.parse(l)).filter((m) => m.id != null);
    await waitUntil(() => answers().length === calls.length, 4000, "each of them was answered");
    return calls.map((_, id) => answers().find((m) => m.id === id));
  };
  return { s, c, sessionId, atOnce, onTry: (fn) => { tried = fn; }, request: () => s.client.call("session.request", { sessionId, text: "make it bold" }), now: () => (existsSync(file) ? readFileSync(file, "utf8").trim() : "gone") };
}

for (const what of ["write", "run"]) for (const [press, ends] of Object.entries(PRESSES)) {
  for (const order of ["the yes in the same moment, after it", "the yes in the same moment, before it", "the yes once it is through"]) {
    test(`${press} while a card asks to ${what === "write" ? "write a file" : "run a command"}, ${order}: it isn't done`, async (t) => {
      const { s, c, sessionId, atOnce, request, now } = await asked(t, what);
      await request();
      const card = await c.waitFor("permission", { where: (e) => e.permission.kind === "host" });
      const yes = ["session.answer", { id: card.id, grant: true }];
      if (order.endsWith("after it")) assert.equal((await atOnce([press, {}], yes))[0].error, undefined);
      else if (order.endsWith("before it")) assert.deepEqual((await atOnce(yes, [press, {}])).map((a) => a.error), [undefined, undefined]);
      else await s.client.call(press, { sessionId });
      await c.waitFor(ends);
      if (order.endsWith("through")) await assert.rejects(s.client.call("session.answer", { sessionId, id: card.id, grant: true }), /No question is waiting/);
      await ms(400);
      assert.equal(now(), "before");
    });
  }
}

for (const what of ["write", "run"]) test(`a yes and no Stop: ${what === "write" ? "the file is written" : "the command runs"}`, async (t) => {
  const { c, atOnce, request, now } = await asked(t, what);
  await request();
  const card = await c.waitFor("permission", { where: (e) => e.permission.kind === "host" });
  assert.deepEqual((await atOnce(["session.answer", { id: card.id, grant: true }])).map((a) => a.error), [undefined]);
  await waitUntil(() => now() === "after", 4000, "it is done");
});

for (const autonomy of ["ask", "auto"]) {
  test(`Stop just before the card would come up${autonomy === "auto" ? " (with autopilot: just before it goes ahead)" : ""}: no card comes, and nothing is done`, async (t) => {
    const { s, c, sessionId, onTry, request, now } = await asked(t, "write", { autonomy });
    const { resolved } = s.settings, waits = [];
    let hold = false;
    s.settings.resolved = async (...a) => { if (hold) await new Promise((r) => waits.push(r)); return resolved(...a); };
    onTry(() => { hold = true; });
    await request();
    await waitUntil(() => waits.length, 4000, "it is about to ask");
    await s.client.call("session.cancel", { sessionId });
    await c.waitFor("cancelled");
    hold = false;
    for (const go of waits) go();
    await ms(400);
    assert.deepEqual(c.byType("permission"), []);
    assert.equal(now(), "before");
  });
}
