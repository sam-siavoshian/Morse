// Stop while Morse waits for something (the app, its own server, another app) before the next step: the step
// isn't taken any more, with autopilot or without, and what lands after the Stop is taken back.
import { startTestService, collect } from "./helper.js";
import test from "node:test";
import assert from "node:assert/strict";
import { fakeTarget, hands, reply, tool, say } from "./fakes.js";

const ms = (n) => new Promise((r) => setTimeout(r, n));

// The first call of obj[name] waits until go(); reached: it is waiting. after: it was done already, and only its answer waits. skip: so many go through before.
function hold(obj, name, { after = false, skip = 0 } = {}) {
  const real = obj[name];
  let go, there, first = true;
  const reached = new Promise((r) => { there = r; }), gate = new Promise((r) => { go = r; });
  obj[name] = async (...a) => {
    if (!first || skip-- > 0) return real.apply(obj, a);
    first = false;
    const r = after ? await real.apply(obj, a) : null;
    there();
    await gate;
    return after ? r : real.apply(obj, a);
  };
  return { reached, go };
}
// The same for the first thing an app is asked to put on, which only exists once it is attached.
function holdApply(adapter) {
  const { attach } = adapter;
  let there;
  const reached = new Promise((r) => { there = r; }), held = {};
  adapter.attach = async (...a) => {
    const session = await attach.apply(adapter, a);
    if (!held.go) { const h = hold(session, "apply"); held.go = h.go; h.reached.then(there); }
    return session;
  };
  return { reached, go: () => held.go() };
}

const steps = (...calls) => ({ step }) => (calls[step] ? reply(...calls[step]) : say("Done."));
const CSS = (css, more = {}) => ({ kind: "web", css, ...more });
const chrome = () => Object.assign(fakeTarget({ name: "Google Chrome", kind: "browser" }), { signing: { signed: true, hardened: true, getTaskAllow: false, sip: false } });
const relaunched = ({ s }) => s.composition.targets._calls.relaunch.length;
const server = async ({ s }) => (await s.composition.backend.status()).features;
const feature = [tool("workspace_write", { path: "tea/feature.json", content: JSON.stringify({ id: "tea", title: "Tea", routes: [{ method: "GET", path: "/get", handler: "get" }], permissions: {} }) }),
  tool("workspace_write", { path: "tea/handler.js", content: "export function get() { return {}; }\n" })];

// fakes: the app and what the model does; hold: what Morse waits for as Stop is pressed; done: what must not have happened.
const CASES = {
  "whether the app must be reopened": () => ({
    fakes: { webNeedsRelaunch: true, script: steps([tool("mod_preview", { parts: [CSS("b{}")] })]) },
    hold: ({ s }) => hold(s.composition.adapters.get("web"), "probe"), done: relaunched, usual: 1,
  }),
  "whether a copy of the app is needed": () => ({
    fakes: { targets: [chrome()], nativeMac: true, shadow: async () => ({ ok: true, shadowExe: "/tmp/copy/Chrome", shadowBundle: "/tmp/copy" }), script: steps([tool("native_inspect", { what: "modules" })]) },
    hold: ({ s }) => hold(s.composition.adapters.get("native"), "probe"), done: relaunched, usual: 1,
  }),
  "the copy of the app": () => {
    const made = { copy: async () => ({ ok: true, shadowExe: "/tmp/copy/Chrome", shadowBundle: "/tmp/copy" }) }, held = hold(made, "copy", { after: true });
    return {
      fakes: { targets: [chrome()], nativeMac: true, shadow: (...a) => made.copy(...a), script: steps([tool("native_inspect", { what: "modules" })]) },
      hold: () => held, done: relaunched, usual: 1,
    };
  },
  "an app the person opened again": () => ({
    fakes: { script: steps([tool("ui_act", { kind: "key", combo: "Return" })]) },
    hold: ({ s }) => {
      const { targets } = s.composition;
      targets._list.push(fakeTarget({ pid: 4300 }));
      targets.alive = (pid) => pid !== 4242;
      return hold(targets, "list");
    },
    done: (x) => x.pressed.length, usual: 1,
  }),
  "the app, to press a key in it": () => ({
    fakes: { script: steps([tool("ui_act", { kind: "key", combo: "Return" })]) },
    hold: ({ s }) => hold(s.composition.adapters.get("ui"), "attach", { after: true }), done: (x) => x.pressed.length, usual: 1,
  }),
  "a function it is starting to watch": () => ({
    fakes: { script: steps([tool("native_hook", { target: { kind: "export", symbol: "open" }, action: { kind: "observe", onEnter: "emit({hit:1})" } })]) },
    hold: ({ s }) => holdApply(s.composition.adapters.get("native")), done: ({ s }) => s.composition.adapters._page("app:spotify").length, usual: 1,
  }),
  "the first part of a change, with another one to come": () => ({
    fakes: { script: steps([tool("mod_preview", { parts: [CSS("one{}"), CSS("two{}")] })]) },
    hold: ({ s }) => holdApply(s.composition.adapters.get("web")), done: ({ s }) => s.composition.adapters._log.filter((l) => l[1] === "apply" && l[2] === "two{}").length, usual: 1,
  }),
  "which other app a change is for": () => ({
    fakes: { targets: [fakeTarget(), fakeTarget({ id: "app:slack", name: "Slack", pid: 5151 })],
      script: steps([tool("mod_preview", { parts: [CSS("b{}"), CSS("i{}", { targetKey: "slack" })], targets: [{ key: "slack", name: "Slack" }] })]) },
    hold: ({ s }) => hold(s.composition.targets, "list"), done: ({ s }) => s.composition.adapters._log.filter((l) => l[1] === "apply").length, usual: 2,
  }),
  "what its server runs already": () => ({
    fakes: { script: steps(feature, [tool("backend_deploy_feature", { dir: "tea" })]) },
    hold: ({ s }) => hold(s.composition.backend, "features"), done: async (x) => (await server(x)).length, usual: 1,
  }),
  "its server, which takes a new part": () => ({
    fakes: { script: steps(feature, [tool("backend_deploy_feature", { dir: "tea" })]) },
    hold: ({ s }) => hold(s.composition.backend, "deployFeature"), done: async (x) => (await server(x)).length, usual: 1,
  }),
  "its server, which takes the part a preview brings": () => ({
    fakes: { script: steps(feature, [tool("mod_preview", { parts: [CSS("b{}"), { kind: "backend", feature: "tea" }] })]) },
    hold: ({ s: { composition: { backend } } }) => {
      const both = [hold(backend, "deployFeature"), hold(backend.forMods, "deployFeature")];
      return { reached: Promise.race(both.map((h) => h.reached)), go: () => both.forEach((h) => h.go()) };
    },
    done: async (x) => (await server(x)).length, usual: 1,
  }),
  "its server, which takes the new part a second time": () => ({
    fakes: { script: steps(feature, [tool("backend_deploy_feature", { dir: "tea" })], [tool("backend_deploy_feature", { dir: "tea" })]) },
    hold: ({ s }) => hold(s.composition.backend, "deployFeature", { skip: 1 }), done: async (x) => (await server(x)).length, usual: 1,
  }),
};

async function start(t, autonomy, make) {
  const c = make(), s = await startTestService({ autonomy, fakes: c.fakes });
  t.after(s.stop);
  const { sessionId } = await s.client.call("session.open", {}), events = collect(s.client, sessionId), x = { s, pressed: [], events };
  hands.does = (a) => { x.pressed.push(a); };
  t.after(() => { hands.does = null; });
  const ask = () => s.client.call("session.request", { sessionId, text: "make it bold" });
  return { ...x, c, sessionId, ask, stop: () => s.client.call("session.cancel", { sessionId }) };
}

for (const [what, make] of Object.entries(CASES)) {
  test(`nobody stops Morse as it waits for ${what}: the next step is taken`, async (t) => {
    const x = await start(t, "auto", make), held = x.c.hold(x);
    await x.ask();
    await held.reached;
    held.go();
    await x.events.waitFor("done", { timeout: 8000 });
    assert.equal(await x.c.done(x), x.c.usual);
  });
  for (const autonomy of ["auto", "ask"]) {
    test(`Stop while Morse waits for ${what} (${autonomy === "auto" ? "autopilot" : "it asks"}): nothing more is done, and no card comes`, async (t) => {
      const x = await start(t, autonomy, make), held = x.c.hold(x);
      await x.ask();
      // With cards on, one may come before Morse gets there: the person says yes to it.
      const said = new Set(), answers = setInterval(() => {
        for (const { id } of x.events.byType("permission")) if (!said.has(id)) { said.add(id); x.s.client.call("session.answer", { sessionId: x.sessionId, id, grant: true }).catch(() => {}); }
      }, 10);
      await held.reached;
      clearInterval(answers);
      const cards = x.events.byType("permission").length;
      await x.stop();
      held.go();
      await ms(500);
      assert.equal(await x.c.done(x), 0);
      assert.equal(x.events.byType("permission").length, cards, "no card after the Stop");
      assert.equal(x.events.types().at(-1), "cancelled");
      assert.deepEqual(x.events.byType("error"), []);
    });
  }
}

for (const [how, last] of [["set up again", tool("backend_deploy_feature", { dir: "tea" })], ["shown in a preview", tool("mod_preview", { parts: [CSS("b{}"), { kind: "backend", feature: "tea" }] })]]) {
  test(`a server part that was there before, with the server off, ${how}: Undo leaves it there`, async (t) => {
    const x = await start(t, "auto", () => ({ fakes: { script: steps(feature, [last], [tool("mod_preview", { parts: [CSS("i{}")] })]) } })), { backend } = x.s.composition, { features } = backend;
    await backend.deployFeature("tea");
    await backend.stop();
    backend.features = async () => ((await backend.status()).running ? features.call(backend) : []); // as compose.js has it
    await x.ask();
    await x.events.waitFor("done", { timeout: 8000 });
    await x.s.client.call("session.undo", { sessionId: x.sessionId });
    assert.deepEqual(await server(x), ["tea"]);
  });
}

test("the next request, waiting for the same app as the stopped one, reaches it all the same", async (t) => {
  const x = await start(t, "auto", CASES["whether the app must be reopened"]), held = x.c.hold(x);
  await x.ask();
  await held.reached;
  await x.stop();
  const from = x.events.mark();
  await x.ask();
  await ms(200);
  held.go();
  const done = await x.events.waitFor("done", { from, timeout: 10_000 });
  assert.ok(done.mod, done.summary);
  assert.equal(relaunched(x), 1);
});

for (const [when, name] of [["reads its settings", "first"], ["has just looked at the app", "second"]]) {
  test(`Stop in the first moment of a request, while Morse ${when}: it never begins`, async (t) => {
    const x = await start(t, "auto", () => ({ fakes: { script: steps([tool("mod_preview", { parts: [CSS("b{}")] })]) } }));
    const { resolved } = x.s.settings, waits = [];
    let calls = 0;
    x.s.settings.resolved = async (...a) => { if (++calls === (name === "first" ? 1 : 2)) await new Promise((r) => waits.push(r)); return resolved.apply(x.s.settings, a); };
    const asked = x.ask();
    for (const end = Date.now() + 5000; !waits.length && Date.now() < end;) await ms(10);
    assert.ok(waits.length, "it is reading them");
    await x.stop();
    waits[0]();
    assert.deepEqual(await asked, { ok: false, cancelled: true });
    await ms(300);
    assert.equal(x.s.composition.agent.runs.length, 0);
    assert.equal(x.events.types().at(-1), "cancelled");
  });
}
