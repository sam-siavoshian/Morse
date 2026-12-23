// A feature goes on just as its tab leaves: only the app it was meant for has it, with its
// data and its program actions. In a real Chromium, held at exactly that moment.
import "../helpers/home.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { applyMod, createMod, fakeBackend } from "../../src/mods/index.js";
import { sameApp } from "../../src/adapters/web/documents.js";
import { startChromium, NO_CHROMIUM } from "./helpers/chromium.js";

test("which two addresses are one app's", () => {
  for (const [a, b] of [["https://a.com/x", "https://a.com/y?z#q"], ["app://main/x", "app://main/y"], ["file:///a/i.html?x", "file:///a/i.html#y"], ["myapp:home#1", "myapp:home#2"]]) assert.ok(sameApp(a, b), `${a} ${b}`);
  for (const [a, b] of [["https://a.com/", "https://b.com/"], ["https://a.com/", "http://a.com/"], ["https://a.com/", "https://a.com:8443/"], ["app://main/", "app://other/"], ["file:///a/i.html", "file:///a/j.html"], ["file:///a", "https://a/"],
    ["myapp:home", "myapp:other"], ["myapp:home", "https://a.com/"], ["about:blank", "https://a.com/"], ["", "https://a.com/"], ["https://a.com/", ""]]) assert.ok(!sameApp(a, b), `${a} ${b}`);
});

test("a feature that goes on just as its tab leaves", { timeout: 60000 }, async (t) => {
  const b = await startChromium({ "*": "<!doctype html><title>page</title><p>page</p>" });
  if (!b) return t.skip(NO_CHROMIUM);
  let hits = 0;
  const server = http.createServer((q, r) => { hits++; r.writeHead(200, { "content-type": "application/json" }); r.end('{"name":"Private"}'); });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const backend = fakeBackend({ url: `http://127.0.0.1:${server.address().port}`, token: "T0K" });
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "morse-way-")));
  for (const f of ["mine.html", "other.html"]) await fs.writeFile(path.join(dir, f), `<!doctype html><title>${f}</title><p>${f}</p>`);
  const mine = pathToFileURL(path.join(dir, "mine.html")).href, another = pathToFileURL(path.join(dir, "other.html")).href;
  const elsewhere = `${b.origin.replace("127.0.0.1", "localhost")}/plain`;

  // Every session's send: `leave` runs once, as the feature goes on the page. `late`: just before its code runs.
  const sessions = Object.getPrototypeOf(b.person.root.constructor.prototype), send = sessions.send;
  let leave = null, late = false;
  // The page's context as the adapter heard of it, so that a test can take it away and bring it back.
  // deaf: the browser's word that a tab has another address hasn't come yet.
  const emit = sessions.emit, contexts = new Map();
  let deaf = false;
  sessions.emit = function (event, params) {
    if (deaf && event === "Target.targetInfoChanged") return;
    if (event === "Runtime.executionContextCreated" && params.context.auxData?.isDefault) contexts.set(this, params);
    return emit.call(this, event, params);
  };
  const unknown = (own) => { const c = contexts.get(own); own.emit("Runtime.executionContextDestroyed", { executionContextId: c.context.id }); return () => own.emit("Runtime.executionContextCreated", c); };
  sessions.send = async function (method, params, ...more) {
    if (leave && (late ? method === "Runtime.evaluate" && /window\.notes = 1/.test(params.expression) : method === "Page.addScriptToEvaluateOnNewDocument" && /window\.notes = 1/.test(params.source))) {
      const go = leave; leave = null;
      await go(this);
    }
    return send.call(this, method, params, ...more);
  };
  // What any script of the page gets: is the feature there, its data, its program actions.
  const gets = (page) => page.eval(`(async () => {
    const wait = (p) => Promise.race([p, new Promise((r) => setTimeout(r, 1500, "no answer"))]);
    const data = globalThis.__morseBackendCall ? await wait(__morseBackendCall("notes", "/own", {}).then((r) => r.body.name, () => "refused")) : "no way";
    const tabs = globalThis.api ? await wait(api.program.tabs.list().then(() => "listed", () => "refused")) : "no way";
    return { feature: !!globalThis.notes, data, tabs };
  })()`);
  const HAS = { feature: true, data: "Private", tabs: "listed" };
  const scene = async (name, { from = "/u/0/a", where = [`${b.origin}/u/0*`], first, go, at = false, want, then }) => {
    const page = await b.open(from), s = await b.attach(page);
    try {
      await first?.(page, s);
      late = at; leave = (own) => go(page, own); hits = 0;
      const tx = await applyMod(createMod({ title: "x", match: { id: "app" }, parts: [{ kind: "backend", feature: "notes" }, { kind: "web", where: { url: where }, js: "window.notes = 1; window.api = morse; morse.backend('notes');", program: ["tabs.list"] }] }), { web: s }, { backend });
      assert.equal(tx.ok, true, `${name}: ${tx.error}`);
      assert.equal(leave, null, `${name}: it did leave at that moment`);
      const got = await gets(page);
      assert.deepEqual(got, want, name);
      assert.equal(hits, want.data === "Private" ? 1 : 0, name);
      await then?.(page);
    } finally { leave = null; deaf = false; await s.detach(); await page.close().catch(() => {}); }
  };
  const none = async (page) => { const got = await gets(page); assert.ok(!got.feature && got.data !== "Private" && got.tabs !== "listed", JSON.stringify(got)); };
  const NONE = { feature: false, data: "refused", tabs: "no way" };
  try {
    for (const at of [false, true]) {
      const when = at ? "as its code goes there" : "as it is set up";
      await scene(`to another site, ${when}`, { at, go: (p) => p.goto(elsewhere), want: NONE, then: async (p) => { await p.goto("/u/0/a"); assert.deepEqual(await gets(p), HAS, "back at the app it is there"); await p.goto(elsewhere); await none(p); } });
      await scene(`the app changes its own address, ${when}`, { at, go: (p) => p.eval("history.pushState({}, '', '/start'), 1"), want: HAS });
      await scene(`the app loads another of its pages, ${when}`, { at, go: (p) => p.goto("/u/0/c"), want: HAS });
      await scene(`a file, its hash changes, ${when}`, { at, from: mine, where: [mine], go: (p) => p.eval("location.hash = 'x', 1"), want: HAS });
      await scene(`a file, to another file, ${when}`, { at, from: mine, where: [mine], go: (p) => p.goto(another), want: NONE });
      await scene(`a file, to a site, ${when}`, { at, from: mine, where: [mine], go: (p) => p.goto(elsewhere), want: NONE });
    }
    // The document is known, where to run code in it not yet: a page still loading gets its feature all the same.
    await scene("the context comes a moment later", { go: (_p, own) => { setTimeout(unknown(own), 60); }, want: HAS });
    await scene("the same, and the app changes its own address", { go: async (p, own) => { setTimeout(unknown(own), 60); await p.eval("history.pushState({}, '', '/start'), 1"); }, want: HAS });
    // It doesn't come, and the tab is on another site by the time code is sent: nothing of the feature runs there.
    await scene("no context, then to another site", { go: (p, own) => { unknown(own); late = true; leave = () => p.goto(elsewhere); }, want: NONE, then: async (p) => { await p.goto("/u/0/a"); assert.deepEqual(await gets(p), HAS); } });
    // The app has moved on by itself to where the feature isn't meant for, and Morse still judged the address before:
    // it has the feature when its code ran there, and nothing of it when it couldn't.
    const movedOn = { from: "/start", first: async (p, s) => { await s.apply({ kind: "css", css: "p{}" }); await p.goto("/u/0/a"); await s.inspect({ what: "eval", expression: "1" }); deaf = true; await p.eval("history.pushState({}, '', '/start'), 1"); await s.inspect({ what: "eval", expression: "1" }); } };
    await scene("moved on before, its code runs", { ...movedOn, go: () => {}, want: HAS });
    let back;
    await scene("moved on before, no context", { ...movedOn, go: (_p, own) => { back = unknown(own); }, want: { feature: false, data: "no answer", tabs: "no way" }, then: async (p) => { back(); assert.deepEqual(await gets(p), NONE); } });
    // Between two documents Morse knows of none: nobody is counted until the page says which one it is.
    await scene("no document known", { go: (_p, own) => own.emit("Runtime.executionContextsCleared", {}), want: { feature: true, data: "no answer", tabs: "no answer" }, then: async (p) => { await p.reload(); assert.deepEqual(await gets(p), HAS); } });
  } finally {
    sessions.send = send; sessions.emit = emit;
    server.closeAllConnections(); server.close();
    await b.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});
