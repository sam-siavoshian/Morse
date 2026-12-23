// Stop while Morse looks at the app or sets up a server part: nothing is reopened, asked or left on the server after it.
import { startTestService, collect } from "./helper.js";
import test from "node:test";
import assert from "node:assert/strict";
import { reply, tool, say } from "./fakes.js";

const ms = (n) => new Promise((r) => setTimeout(r, n));
const gate = () => { let open; const p = new Promise((r) => { open = r; }); return Object.assign(p, { open }); };

for (const autonomy of ["ask", "auto"]) for (const stopped of [false, true]) {
  test(`${autonomy}: Morse looks whether the app has to be reopened${stopped ? ", and Stop is pressed meanwhile: it isn't, and nobody is asked" : ": it is reopened"}`, async (t) => {
    const s = await startTestService({ autonomy, fakes: { webNeedsRelaunch: true, script: ({ step }) => (step === 0 ? reply(tool("mod_preview", { parts: [{ kind: "web", css: "b{}" }] })) : say("Done.")) } });
    t.after(s.stop);
    const begun = gate(), hold = gate(), { adapters } = s.composition, get = adapters.get.bind(adapters);
    let held = false;
    adapters.get = (name) => {
      const a = get(name);
      if (name !== "web" || held) return a;
      return { ...a, attach: a.attach.bind(a), probe: async (x) => { const r = await a.probe(x); if (!held) { held = true; begun.open(); await hold; } return r; } };
    };
    const { sessionId } = await s.client.call("session.open", {}), c = collect(s.client, sessionId);
    await s.client.call("session.request", { sessionId, text: "hide the sidebar" });
    await begun;
    if (stopped) { await s.client.call("session.cancel", { sessionId }); await c.waitFor("cancelled"); }
    hold.open();
    if (!stopped && autonomy === "ask") { const { id } = await c.waitFor("permission"); await s.client.call("session.answer", { sessionId, id, grant: true }); }
    if (!stopped) await c.waitFor("done", { timeout: 10_000 });
    await ms(500);
    assert.deepEqual({ reopened: s.composition.targets._calls.relaunch.length, cards: c.byType("permission").length }, { reopened: stopped ? 0 : 1, cards: !stopped && autonomy === "ask" ? 1 : 0 });
  });
}

for (const stopped of [false, true]) {
  test(`a server part is about to be set up${stopped ? ", and Stop is pressed: it isn't there afterwards" : ": it is"}`, async (t) => {
    const s = await startTestService({ autonomy: "auto" });
    t.after(s.stop);
    const { backend } = s.composition, begun = gate(), hold = gate(), { features, deployFeature } = backend;
    let held = false, set = 0;
    backend.features = async (...a) => { const r = await features.apply(backend, a); if (s.running && !held) { held = true; begun.open(); await hold; } return r; };
    backend.deployFeature = (...a) => { set++; return deployFeature.apply(backend, a); };
    const { sessionId } = await s.client.call("session.open", {}), c = collect(s.client, sessionId);
    s.running = true;
    await s.client.call("session.request", { sessionId, text: "backend: export it" });
    await begun;
    if (stopped) { const over = s.client.call("session.cancel", { sessionId }); await Promise.race([over, ms(1000)]); hold.open(); await over; }
    else { hold.open(); await c.waitFor("done", { timeout: 10_000 }); }
    await ms(500);
    const there = (await features.call(backend)).map((f) => f.id || f);
    assert.equal(there.length, stopped ? 0 : 1);
    if (stopped) assert.equal(set, 0, "nor was it ever"); // else: once by itself, and a preview may set it up again
  });
}

// A preview sets its server part up again from its folder (applyBackendPart): Stop while that goes on.
const TEA = [tool("workspace_write", { path: "tea/feature.json", content: JSON.stringify({ id: "tea", title: "Tea", routes: [{ method: "GET", path: "/get", handler: "get" }], permissions: {} }) }),
  tool("workspace_write", { path: "tea/handler.js", content: "export function get() { return {}; }\n" })];
const deployed = [tool("backend_deploy_feature", { dir: "tea" })], shown = [tool("mod_preview", { parts: [{ kind: "web", css: "b{}" }, { kind: "backend", feature: "tea" }] })];
for (const first of [true, false]) for (const wait of ["ensureRunning", "deployFeature", "nothing, Undo"]) {
  test(`a change with a server part goes on (${first ? "deployed first" : "never deployed by itself"}), Stop while it waits for ${wait}: nothing is left on the server`, async (t) => {
    const steps = first ? [TEA, deployed, shown] : [TEA, shown];
    const s = await startTestService({ autonomy: "auto", fakes: { script: ({ step }) => (steps[step] ? reply(...steps[step]) : say("Done.")) } });
    t.after(s.stop);
    const { backend } = s.composition, { forMods } = backend, begun = gate(), hold = gate(), real = forMods[wait];
    if (real) forMods[wait] = async (...a) => { begun.open(); await hold; return real.apply(forMods, a); };
    const { sessionId } = await s.client.call("session.open", {}), c = collect(s.client, sessionId);
    await s.client.call("session.request", { sessionId, text: "make it bold" });
    if (real) { await begun; await s.client.call("session.cancel", { sessionId }); hold.open(); }
    else { await c.waitFor("done", { timeout: 10_000 }); assert.deepEqual((await backend.status()).features, ["tea"]); await s.client.call("session.undo", { sessionId }); }
    await ms(500);
    assert.deepEqual((await backend.status()).features, []);
  });
}

test("Stop while the server takes a new part for long, and the next request sets the same one up: that one stays as the first is through", async (t) => {
  const steps = [TEA, deployed, shown];
  const s = await startTestService({ autonomy: "auto", fakes: { script: ({ step }) => (steps[step] ? reply(...steps[step]) : say("Done.")) } });
  t.after(s.stop);
  const { backend } = s.composition, { deployFeature } = backend, begun = gate(), hold = gate();
  let first = true;
  backend.deployFeature = async (...a) => { if (first) { first = false; begun.open(); await hold; } return deployFeature.apply(backend, a); };
  const { sessionId } = await s.client.call("session.open", {}), c = collect(s.client, sessionId);
  await s.client.call("session.request", { sessionId, text: "make it bold" });
  await begun;
  await s.client.call("session.cancel", { sessionId });
  const from = c.mark();
  await s.client.call("session.request", { sessionId, text: "make it bold" }); // goes ahead after 5 s at most
  const done = await c.waitFor("done", { from, timeout: 20_000 });
  assert.ok(done.mod, "its change is on screen");
  hold.open();
  await ms(500);
  assert.deepEqual((await backend.status()).features, ["tea"], "on screen, and its server part is there");
  await s.client.call("session.undo", { sessionId });
  await ms(300);
  assert.deepEqual((await backend.status()).features, [], "and goes with it");
});

for (const gone of ["undo", "close"]) {
  test(`the same, and the second one is gone by ${gone} before the first is through: nothing is left on the server`, async (t) => {
    const steps = [TEA, deployed, shown];
    const s = await startTestService({ autonomy: "auto", fakes: { script: ({ step }) => (steps[step] ? reply(...steps[step]) : say("Done.")) } });
    t.after(s.stop);
    const { backend } = s.composition, { deployFeature } = backend, begun = gate(), hold = gate();
    let first = true;
    backend.deployFeature = async (...a) => { if (first) { first = false; begun.open(); await hold; } return deployFeature.apply(backend, a); };
    const { sessionId } = await s.client.call("session.open", {}), c = collect(s.client, sessionId);
    await s.client.call("session.request", { sessionId, text: "make it bold" });
    await begun;
    await s.client.call("session.cancel", { sessionId });
    const from = c.mark();
    await s.client.call("session.request", { sessionId, text: "make it bold" });
    await c.waitFor("done", { from, timeout: 20_000 });
    assert.deepEqual((await backend.status()).features, ["tea"]);
    await s.client.call(`session.${gone}`, { sessionId });
    assert.deepEqual((await backend.status()).features, []);
    hold.open();
    await ms(500);
    assert.deepEqual((await backend.status()).features, [], "the first one takes back what it put up");
  });
}
