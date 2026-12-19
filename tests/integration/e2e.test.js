// End to end, with nothing between the person and the app stubbed out except
// the model and REA:
//
//   a real Chromium, started the way a person starts an app (Morse does not
//   launch it), showing a page from a local server  →  the real daemon over its
//   socket  →  session.open on that process (the real targets area classifies
//   it)  →  the real runAgent with its real OpenAI runner and real tool handlers,
//   driven by a scripted model  →  the real web adapter  →  the real mods
//   transaction  →  the page itself, read back through its own DevTools target.
//
// It proves: a visible change is applied live and read back from the page;
// undo restores the page; keep saves a mod that the watcher takes over, so it
// survives the session closing and a page reload; toggling the mod off and on
// takes it off and puts it back; cancel mid-run restores the page and the
// stale run can't touch it; shutdown leaves the page exactly as it was; and
// the one-time reopen: an app started WITHOUT a debugging port is reopened
// with one after the person says yes, and changed.
//
// REA is a stub (tests/rea covers it); the dossier is not what this tests.
// Skips only when no Chromium binary can be found.

import { home, tempDir } from "../helpers/home.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { existsSync, promises as fs } from "node:fs";
import http from "node:http";
import path from "node:path";

import { createService } from "../../src/service/service.js";
import { createHost } from "../../src/targets/index.js";
import { createClient } from "../../src/service/client.js";
import { createSettings } from "../../src/service/settings.js";
import { realComposition } from "../../src/service/compose.js";
import { runAgent } from "../../src/agent/index.js";
import { scriptedModel, tool, reply, say } from "../service/fakes.js";
import { collect, waitUntil } from "../service/helper.js";

void home;

function chromiumPath() {
  const require = createRequire(import.meta.url);
  const roots = [process.env.NODE_PATH, "/opt/node22/lib/node_modules", "/opt/node-tools/node_modules", "/usr/local/lib/node_modules", "/usr/lib/node_modules"].filter(Boolean);
  for (const spec of ["playwright", "playwright-core", ...roots.map((r) => path.join(r, "playwright"))]) {
    try { const p = require(spec).chromium.executablePath(); if (p && existsSync(p)) return p; } catch {}
  }
  return null;
}
const CHROME = chromiumPath();
const skip = CHROME ? false : "no Chromium binary (install playwright's chromium)";

const PAGE = `<!doctype html><title>Shop</title>
<body><h1 id="title">A shop</h1><div id="ad" style="display:block">BUY NOW</div><p id="text">Real content.</p></body>`;

// served(): how many times the page has been sent (to know the browser is up and showing it).
async function pageServer(t) {
  let served = 0;
  const srv = http.createServer((_q, s) => { s.writeHead(200, { "content-type": "text/html" }); s.end(PAGE, () => served++); });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  t.after(() => srv.close());
  return { url: `http://127.0.0.1:${srv.address().port}/`, served: () => served };
}

// Start Chromium as a person would; Morse is not involved. Returns once it is
// up: its DevToolsActivePort is written, or (no port) it has loaded the page.
async function startChromium({ url, served }, { debugPort = true } = {}) {
  const profile = tempDir("morse-e2e-chrome-");
  const args = ["--headless=new", "--no-first-run", "--no-default-browser-check", "--disable-gpu", `--user-data-dir=${profile}`,
    // Linux: as root, and on hosts that restrict unprivileged user namespaces
    // (Ubuntu 24.04, GitHub's runners), Chromium's sandbox can't start and the
    // browser exits at once. Playwright passes this flag by default for the same reason.
    ...(process.platform === "linux" ? ["--no-sandbox"] : []),
    // Windows runner: Chromium's network service sandbox fails there ("Network
    // service crashed or was terminated, restarting service", after an access
    // denied), and the navigation in flight is lost, so the first page stays "".
    // The test's own Chromium runs the network service unsandboxed there.
    ...(process.platform === "win32" ? ["--disable-features=NetworkServiceSandbox"] : []),
    ...(debugPort ? ["--remote-debugging-port=0"] : []), url];
  const child = spawn(CHROME, args, { stdio: "ignore", detached: false });
  child.on("error", () => {});
  if (debugPort) await waitUntil(() => existsSync(path.join(profile, "DevToolsActivePort")), 15000, "Chromium up");
  else await waitUntil(() => served() > 0, 15000, "Chromium showing the page");
  return { child, profile };
}

// Read the page through its own DevTools target: what the person would see.
// `where` is the Chromium profile (port in DevToolsActivePort), or { pid } of a
// process started with --remote-debugging-port=N (which writes no such file).
async function devtoolsPort(where) {
  if (where.pid) {
    // the command line through Morse's own process listing, so this works on every OS
    const row = createHost().process.listProcesses().find((p) => p.pid === where.pid);
    return Number(/--remote-debugging-port=(\d+)/.exec(row?.cmd || "")[1]);
  }
  return Number((await fs.readFile(path.join(where, "DevToolsActivePort"), "utf8")).split("\n")[0]);
}
async function pageEval(where, expression) {
  const port = await devtoolsPort(where);
  const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const page = list.find((x) => x.type === "page" && /^http/.test(x.url));
  if (!page) throw new Error(`no http page among the DevTools targets: ${JSON.stringify(list.map((x) => [x.type, x.url]))}`);
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  const send = (method, params) => new Promise((resolve) => {
    const id = Math.floor(Math.random() * 1e9);
    ws.addEventListener("message", function on(m) { const d = JSON.parse(m.data); if (d.id === id) { ws.removeEventListener("message", on); resolve(d.result); } });
    ws.send(JSON.stringify({ id, method, params }));
  });
  try {
    if (expression === "reload") { await send("Page.reload", {}); return null; }
    const r = await send("Runtime.evaluate", { expression, returnByValue: true });
    // A throw in the page (no #ad: the page has no document, or not this one) names the page and its state.
    if (r?.exceptionDetails) {
      const where = (await send("Runtime.evaluate", { expression: "`${location.href} ${document.readyState}, ${document.documentElement?.outerHTML.length ?? 0} chars`", returnByValue: true }))?.result?.value;
      throw new Error(`in ${page.url} (${where}): ${r.exceptionDetails.exception?.description || r.exceptionDetails.text}`);
    }
    return r.result.value;
  } finally { ws.close(); }
}
// Every page target of the browser, each with what it shows (for a failure's message).
async function everyPage(where) {
  try {
    const port = await devtoolsPort(where);
    const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    const out = [];
    for (const x of list) {
      let shows = "?";
      if (x.type === "page") {
        try {
          const ws = new WebSocket(x.webSocketDebuggerUrl);
          await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
          shows = await new Promise((resolve) => {
            ws.onmessage = (m) => resolve(JSON.parse(m.data).result?.result?.value);
            ws.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression: "`${location.href} ${document.readyState}, ad ${document.getElementById('ad') && getComputedStyle(document.getElementById('ad')).display}`", returnByValue: true } }));
            setTimeout(() => resolve("no answer"), 2000);
          });
          ws.close();
        } catch (e) { shows = `unreachable: ${e?.message || e}`; }
      }
      out.push(`${x.type} ${x.id} ${x.url} -> ${shows}`);
    }
    return `port ${port}: ${out.length ? out.join("; ") : "no targets"}`;
  } catch (e) { return `can't list the pages: ${e?.message || e}`; }
}
let lastLook = null; // the last reason looks() failed, for a timeout's message
const seen = (where) => looks(where).catch((e) => { lastLook = e?.message || String(e); return null; });
const looks = (where) => pageEval(where, `JSON.stringify({ ad: getComputedStyle(document.getElementById("ad")).display, banner: document.getElementById("morse-banner")?.textContent || null, title: getComputedStyle(document.getElementById("title")).color })`).then(JSON.parse);
const CLEAN = { ad: "block", banner: null, title: "rgb(0, 0, 0)" };

// The model's side of the conversation, per request.
function script(gate) {
  return async ({ request, step, results }) => {
    if (/slow/.test(request)) {
      return [
        () => reply(tool("mod_preview", { parts: [{ kind: "web", css: "#title{color:rgb(255, 0, 0)!important}" }] })),
        async () => { await gate.promise; return reply(tool("mod_preview", { parts: [{ kind: "web", css: "#text{display:none}" }] })); },
        () => say("Done."),
      ][Math.min(step, 2)]();
    }
    const banner = /banner/.test(request);
    return [
      () => reply(tool("report", { message: "Looking for the ad" }), tool("web_inspect", { what: "computed", selector: "#ad", props: ["display"] })),
      () => reply(tool("mod_preview", { parts: [
        { kind: "web", css: "#ad{display:none!important}" },
        ...(banner ? [{ kind: "web", js: "document.body.prepend(morse.el('div', { id: 'morse-banner', textContent: 'Hidden by Morse' }))" }] : []),
      ] })),
      () => reply(tool("web_eval", { expression: "getComputedStyle(document.getElementById('ad')).display" })),
      () => say(results[0]?.text.includes("none") ? "The ad is gone.\n\nIt's live now: keep it or undo it." : "That didn't take."),
    ][Math.min(step, 3)]();
  };
}

async function startService(t, { autonomy } = {}) {
  const dir = tempDir("morse-e2e-svc-");
  const settings = createSettings({ file: path.join(dir, "settings.json") });
  // "ask" for a test of the person's card; Morse's default is autopilot.
  if (autonomy) await settings.set({ autonomy });
  const real = await realComposition({ settings });
  const gate = {}; gate.promise = new Promise((r) => (gate.open = r));
  const sdk = scriptedModel(script(gate));
  const composition = {
    ...real,
    rea: { ensureRea: async () => ({ ok: true }), loadDossier: async () => null, buildDossier: async (tg) => ({ summary: `${tg.name}: a browser page`, limits: [] }), reaMcpConfig: () => null },
    agent: { runAgent: (o) => runAgent({ ...o, deps: { ...o.deps, fetch: sdk.fetch, openaiKey: "scripted", detectOpts: { openai: { apiKey: "scripted" } } } }) },
  };
  const sock = path.join(dir, "s.sock");
  // The service's log, kept so a failure can show it (MORSE_DEBUG prints it as it goes).
  const logs = [];
  const log = (...a) => {
    const line = `${new Date().toISOString().slice(11, 23)} ${a.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" ")}`;
    logs.push(line); if (logs.length > 200) logs.shift();
    if (process.env.MORSE_DEBUG) console.error("[svc]", line);
  };
  const service = await createService({ log, composition, socketPath: sock, workRoot: path.join(dir, "work"), settings, watchInterval: 60_000 });
  await service.start();
  const client = createClient({ socketPath: sock });
  await client.open();
  await client.call("subscribe");
  t.after(async () => { client.close(); await service.stop(); });
  return { service, client, sdk, gate, logs };
}

test("a running Chromium page: preview, undo, keep, survive close and reload, toggle, cancel, shut down clean", { skip, timeout: 120_000 }, async (t) => {
  const page = await pageServer(t);
  const { child, profile } = await startChromium(page);
  t.after(() => child.kill("SIGKILL"));
  await waitUntil(async () => (await seen(profile))?.ad === "block", 30000, "page loaded").catch((e) => { throw new Error(`${e.message} (${lastLook})`); });
  const { service, client, sdk, gate, logs } = await startService(t);

  const opened = await client.call("session.open", { pid: child.pid });
  assert.equal(opened.target.kind, "browser", "the real targets area classified the process");
  assert.ok(opened.capabilities.web.ok);
  const c = collect(client, opened.sessionId);
  const sid = opened.sessionId;

  // 1. A change, live on the page.
  await client.call("session.request", { sessionId: sid, text: "hide the ad" });
  const done = await c.waitFor("done", { timeout: 20000 });
  assert.equal(done.summary, "It's live now: keep it or undo it.");
  assert.ok(done.mod, "done carries the live preview");
  assert.deepEqual(await looks(profile), { ...CLEAN, ad: "none" });
  assert.ok(sdk.calls.some((x) => x.results.some((r) => /"display":"block"/.test(r.text) || /block/.test(r.text))), "the model read the real page through web_inspect");

  // 2. Undo puts the page back.
  await client.call("session.undo", { sessionId: sid });
  await c.waitFor("reverted");
  assert.deepEqual(await looks(profile), CLEAN);

  // 3. A follow-up with JS too, then keep.
  let mark = c.mark();
  await client.call("session.request", { sessionId: sid, text: "hide the ad and add a banner" });
  await c.waitFor("done", { from: mark, timeout: 20000 });
  assert.deepEqual(await looks(profile), { ...CLEAN, ad: "none", banner: "Hidden by Morse" });
  const saved = await client.call("session.keep", { sessionId: sid });
  assert.deepEqual(await looks(profile), { ...CLEAN, ad: "none", banner: "Hidden by Morse" }, "kept: applied once, by the watcher");
  assert.equal(await pageEval(profile, "document.querySelectorAll('#morse-banner').length"), 1, "not applied twice");
  const onDisk = JSON.parse(await fs.readFile(path.join(process.env.MORSE_HOME, "mods", `${saved.id}.json`), "utf8"));
  assert.equal(onDisk.parts.length, 2);
  assert.deepEqual(service.watcher.appliedTo(opened.target.id), [saved.id]);

  // 4. It outlives the session, and a reload.
  await client.call("session.close", { sessionId: sid });
  assert.deepEqual(await looks(profile), { ...CLEAN, ad: "none", banner: "Hidden by Morse" });
  await pageEval(profile, "reload");
  await waitUntil(async () => (await looks(profile).catch(() => null))?.banner === "Hidden by Morse", 10000, "re-applied after reload");
  assert.equal((await looks(profile)).ad, "none");

  // 5. Off and on again, from the mods list.
  const offAt = new Date().toISOString().slice(11, 23);
  await client.call("mods.toggle", { id: saved.id, active: false });
  await waitUntil(async () => (await looks(profile)).ad === "block", 10000, "toggled off")
    .catch((e) => { throw new Error(`${e.message} (turned off at ${offAt}; the service's log:\n${logs.join("\n")})`); });
  assert.deepEqual(await looks(profile), CLEAN);
  await client.call("mods.toggle", { id: saved.id, active: true });
  await waitUntil(async () => (await looks(profile)).ad === "none", 15000, "toggled on");

  // 6. Cancel mid-run: the preview goes, and the stuck run can't add anything.
  const second = await client.call("session.open", { pid: child.pid });
  const c2 = collect(client, second.sessionId);
  await client.call("session.request", { sessionId: second.sessionId, text: "make the title red, slow" });
  await c2.waitFor("preview", { timeout: 20000 });
  assert.equal((await looks(profile)).title, "rgb(255, 0, 0)");
  await client.call("session.cancel", { sessionId: second.sessionId });
  assert.equal((await looks(profile)).title, "rgb(0, 0, 0)");
  gate.open();
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(await pageEval(profile, "getComputedStyle(document.getElementById('text')).display"), "block", "the cancelled run's late preview was refused");
  assert.equal((await looks(profile)).ad, "none", "the kept mod is untouched by the cancel");

  // 7. Shutdown puts the page back exactly as it was.
  await service.stop();
  assert.deepEqual(await looks(profile), CLEAN);
  assert.equal(await pageEval(profile, "document.querySelectorAll('style,script').length"), 0, "no Morse style or script left in the page");
});

test("an app started without a debugging port: Morse asks, reopens it once, and changes it", { skip, timeout: 120_000 }, async (t) => {
  const { child } = await startChromium(await pageServer(t), { debugPort: false });
  t.after(() => child.kill("SIGKILL"));
  const { client, logs } = await startService(t, { autonomy: "ask" });
  const opened = await client.call("session.open", { pid: child.pid });
  const c = collect(client, opened.sessionId);
  await client.call("session.request", { sessionId: opened.sessionId, text: "hide the ad" });
  // A failure below shows what the session did and what the service logged.
  const story = () => `\nthe session's events: ${JSON.stringify(c.events)}\nthe service's log:\n${logs.join("\n")}`;
  const perm = await c.waitFor("permission", { timeout: 20000 });
  assert.equal(perm.permission.kind, "relaunch");
  await client.call("session.answer", { sessionId: opened.sessionId, id: perm.id, grant: true });
  // The first done or error. One wait for either, not a race of two: the losing
  // waiter's 40 s timer kept the test process open for 40 s after the test.
  await waitUntil(() => c.events.some((e) => e.type === "done" || e.type === "error"), 40000, `done or error${story()}`);
  const end = c.events.find((e) => e.type === "done" || e.type === "error");
  assert.equal(end.type, "done", JSON.stringify(c.events));
  await waitUntil(() => child.exitCode !== null || child.signalCode !== null, 5000, "the original process closed");
  const [info] = (await client.call("session.list")).filter((s) => s.id === opened.sessionId);
  assert.notEqual(info.target.pid, child.pid, "the session follows the reopened process");
  t.after(() => { try { process.kill(info.target.pid, "SIGKILL"); } catch {} });
  await waitUntil(async () => (await seen({ pid: info.target.pid }))?.ad === "none", 10000, "the reopened app shows the change").catch(async (e) => { throw new Error(`${e.message} (${lastLook})\nthe browser's pages: ${await everyPage({ pid: info.target.pid })}${story()}`); });
});
