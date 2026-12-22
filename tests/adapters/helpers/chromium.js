// A real Chromium for the web adapter's live tests: the binary itself, started
// the way a person's browser runs, with nothing else attached to its pages (a
// test driver of its own would change what the page sees: the back/forward
// cache, console handling, pausing). The test is the person: it opens pages,
// clicks and reloads over a second, plain connection that switches nothing on.
//
//   const b = await startChromium({ "/": "<html>…", "/x": (req, res) => … });
//   if (!b) return t.skip(NO_CHROMIUM);
//   const page = await b.open("/");           // a tab; page.eval(js), page.goto(path), …
//   const session = await b.attach(page);     // the web adapter, driving that tab
//   await b.close();

import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { existsSync, promises as fs, readFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import * as web from "../../../src/adapters/web/index.js";
import { BrowserConnection } from "../../../src/adapters/web/transport.js";

const require = createRequire(import.meta.url);
export const NO_CHROMIUM = "no Chromium that starts here (playwright's Chromium isn't installed)";
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function until(fn, ms = 5000, step = 10) {
  const end = Date.now() + ms;
  for (;;) {
    let v; try { v = await fn(); } catch { v = null; }
    if (v || Date.now() > end) return v;
    await sleep(step);
  }
}

function chromiumPath() {
  if (process.env.MORSE_TEST_CHROMIUM && existsSync(process.env.MORSE_TEST_CHROMIUM)) return process.env.MORSE_TEST_CHROMIUM;
  for (const spec of ["playwright", "playwright-core", "/opt/node-tools/node_modules/playwright/index.js"]) {
    try { const p = require(spec).chromium.executablePath(); if (p && existsSync(p)) return p; } catch {}
  }
  return null;
}

// routes: path -> html | { html, headers } | (req, res) => void. "*" catches the rest.
export async function startChromium(routes = {}, { args = [], findable = false } = {}) {
  const exe = chromiumPath();
  if (!exe) return null;
  const site = http.createServer((req, res) => {
    const r = routes[new URL(req.url, "http://x").pathname] ?? routes["*"];
    if (typeof r === "function") return r(req, res);
    if (r == null) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", ...(r.headers || {}) });
    res.end(typeof r === "string" ? r : r.html);
  });
  await new Promise((r) => site.listen(0, "127.0.0.1", r));
  const origin = `http://127.0.0.1:${site.address().port}`;
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), "morse-chromium-"));
  const flags = ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", ...args, "about:blank"];
  if (process.platform === "linux") flags.unshift("--no-sandbox");
  if (process.platform === "win32") flags.unshift("--disable-features=NetworkServiceSandbox");
  const proc = spawn(exe, flags, { stdio: "ignore" });
  let exited = false;
  proc.on("exit", () => { exited = true; });
  proc.on("error", () => { exited = true; });
  const cleanUp = async () => {
    if (!exited) { const gone = new Promise((r) => proc.once("exit", r)); proc.kill("SIGKILL"); await gone; }
    site.closeAllConnections?.(); site.close();
    await fs.rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
  };
  const port = await until(() => exited ? "none" : Number(readFileSync(path.join(profile, "DevToolsActivePort"), "utf8").split("\n")[0]), 20000);
  if (!port || port === "none") { await cleanUp(); return null; }
  // Known to this test alone now: another test's Morse on this computer, whose
  // saved features are for every Chromium, would find it there and join in.
  // findable: attaching finds the port by itself, as it does with a person's app.
  if (!findable) await fs.rm(path.join(profile, "DevToolsActivePort"), { force: true });
  const { webSocketDebuggerUrl } = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
  const person = await BrowserConnection.connect(webSocketDebuggerUrl);

  const pageFor = async (id) => {
    const s = await person.attachToTarget(id);
    const evaluate = async (expression, userGesture = false) => {
      const r = await s.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true, userGesture });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
      return r.result.value;
    };
    const page = {
      id, cdp: s, eval: evaluate,
      until: (expression, ms) => until(() => evaluate(expression), ms),
      loaded: (url) => until(() => evaluate(`document.readyState === "complete" && location.href === ${JSON.stringify(url)}`), 10000),
      async goto(to) { const url = new URL(to, origin).href; await s.send("Page.navigate", { url }); await page.loaded(url); },
      async reload() {
        await evaluate("window.__before = 1");
        await s.send("Page.reload");
        await until(() => evaluate("document.readyState === 'complete' && !window.__before"), 10000);
      },
      close: () => person.root.send("Target.closeTarget", { targetId: id }),
    };
    return page;
  };

  return {
    origin, port, pid: proc.pid, person,
    target: { id: "app", name: "App", pid: proc.pid, platform: process.platform, kind: "browser", owner: { isCurrentUser: true }, window: null },
    async open(to) {
      const { targetId } = await person.root.send("Target.createTarget", { url: "about:blank" });
      const page = await pageFor(targetId);
      await page.goto(to);
      return page;
    },
    pageFor,
    attach(page, opts = {}) {
      return web.attach(opts.target || this.target, { endpoint: { port }, pickPage: (pages) => pages.find((p) => p.id === page?.id), ...opts });
    },
    async close() { person.close(); await cleanUp(); },
  };
}
