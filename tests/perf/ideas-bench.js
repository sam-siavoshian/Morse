#!/usr/bin/env node
// How long the empty box takes to show its first idea, in a real browser
// engine, from the built overlay in <root>/app/ui (build it first: `bun run
// build:ui` in app/). Opens a headless browser, so run it on a test machine,
// not the one you're using.
//
//   node tests/perf/ideas-bench.js [--root <checkout>] [--runs 15] [--session 300] [--server 2480] [--json out.json]
//
// From the shell's morse:open (the bar drawn at the shortcut, its session
// still opening) to the first letter of an idea in the box. The shell's side
// is played back with the times it takes: the session comes `--session` ms
// after the bar; morse:ideas is answered in 2 ms when the service has ideas at
// hand, or after `--server` ms when it has to wait for Morse's server (an ask
// someone waits for: the model's quick answer plus the trip to the server).
// Three cases, and the floor (bar: the box painted at all, ideas or not):
// - ready: ideas for this app are waiting (it was opened before, since the last restart)
// - restarted: it was opened before, but Morse restarted since (an update)
// - new: an app never opened with Morse
// A build that asks only once the session is open is answered as it would be
// then; one that asks before is answered from what the service keeps: the
// ideas waiting (ready, restarted: they're kept on disk) or the list (new).
// Playwright comes from the usual places or MORSE_PLAYWRIGHT (a path to it).

import { createRequire } from "node:module";
import http from "node:http";
import path from "node:path";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const argv = process.argv.slice(2);
const opt = (k, d) => { const i = argv.indexOf(`--${k}`); return i < 0 ? d : argv[i + 1]; };
const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(opt("root", path.join(HERE, "..", "..")));
const UI = path.join(ROOT, "app", "ui");
const RUNS = Number(opt("runs", 15));
const SESSION_MS = Number(opt("session", 300));
const SERVER_MS = Number(opt("server", 2480));
const JSON_OUT = opt("json");

const require = createRequire(import.meta.url);
function playwright() {
  for (const spec of [process.env.MORSE_PLAYWRIGHT, "playwright", "playwright-core"].filter(Boolean)) {
    try { return require(spec); } catch {}
  }
  console.error("ideas-bench: playwright isn't installed (set MORSE_PLAYWRIGHT to its path)");
  process.exit(2);
}

const sorted = (xs) => [...xs].sort((a, b) => a - b);
const med = (xs) => sorted(xs)[Math.floor(xs.length / 2)];
const pct = (xs, p) => sorted(xs)[Math.min(xs.length - 1, Math.floor(xs.length * p))];

function serve() {
  const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css" };
  const server = http.createServer((req, res) => {
    const name = new URL(req.url, "http://x").pathname.replace(/^\//, "");
    if (!/^overlay\.(html|js|css)$/.test(name)) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { "content-type": types[path.extname(name)] });
    res.end(readFileSync(path.join(UI, name)));
  });
  return new Promise((ok) => server.listen(0, "127.0.0.1", () => ok(server)));
}

const IDEAS = ["Explain any failed command in plain words and suggest the fix", "Show which files a command changed when it finishes", "Copy the last command's output with one shortcut"];

// window.morse as preload.cjs exposes it, answering morse:ideas the way the shell and service would.
function bridge({ ideas, serverMs, kase }) {
  const ls = {};
  window.__session = false;
  window.morse = {
    platform: "darwin",
    on(c, f) { (ls[c] ||= []).push(f); return () => { ls[c] = ls[c].filter((x) => x !== f); }; },
    send() {},
    invoke(c) {
      if (c !== "morse:ideas") return Promise.resolve({ apps: [] });
      const after = (ms, v) => new Promise((r) => setTimeout(() => r(v), ms));
      // Before the session: the service's peek, from what it keeps (never the server).
      if (!window.__session) return after(2, kase === "new" ? { source: "list", ideas } : { source: "model", ideas });
      // With the session: ideas.get, waiting for the server unless ideas are waiting.
      return kase === "ready" ? after(2, { source: "model", ideas }) : after(serverMs, { source: "model", ideas });
    },
  };
  window.__emit = (c, p) => { if (c === "morse:session") window.__session = true; (ls[c] || []).forEach((f) => f(p)); };
}

// The floor: from morse:open to the bar's box painted at all (no idea needed).
async function barDrawn(page) {
  return page.evaluate(() => new Promise((done) => {
    const t0 = performance.now();
    window.__emit("morse:open", { target: { name: "Ghostty" }, capabilities: {}, settings: { effectiveHotkey: "Ctrl+Shift+Space" }, sessionId: null, pending: true });
    const look = () => (document.querySelector("textarea") ? requestAnimationFrame(() => done(performance.now() - t0)) : requestAnimationFrame(look));
    look();
  }));
}

// The shell sends the bar's first ideas with morse:open when the service has
// them at hand (app/main.js, ideas.peek); a build that doesn't read them asks.
async function firstIdea(page, sessionMs, ideas) {
  return page.evaluate(({ sessionMs, first, ideas }) => new Promise((done) => {
    const t0 = performance.now();
    window.__emit("morse:open", { target: { name: "Ghostty" }, capabilities: {}, settings: { effectiveHotkey: "Ctrl+Shift+Space" }, sessionId: null, pending: true, ideas });
    setTimeout(() => window.__emit("morse:session", { target: { name: "Ghostty" }, capabilities: {}, settings: {}, sessionId: "s1" }), sessionMs);
    const look = () => {
      const p = document.querySelector("textarea")?.placeholder;
      // The first letter of an idea on screen, after a frame has painted it.
      if (p && first.startsWith(p)) return requestAnimationFrame(() => done(performance.now() - t0));
      requestAnimationFrame(look);
    };
    look();
  }), { sessionMs, first: IDEAS[0], ideas });
}

const pw = playwright();
const server = await serve();
const url = `http://127.0.0.1:${server.address().port}/overlay.html`;
const browser = await pw.chromium.launch();
const out = { root: ROOT, runs: RUNS, sessionMs: SESSION_MS, serverMs: SERVER_MS, cases: {} };
try {
  for (const kase of ["bar", "ready", "restarted", "new"]) {
    const ms = [];
    for (let i = 0; i < RUNS; i++) {
      const page = await browser.newPage({ viewport: { width: 760, height: 640 } });
      await page.addInitScript(bridge, { ideas: IDEAS, serverMs: SERVER_MS, kase: kase === "bar" ? "ready" : kase });
      await page.goto(url);
      await page.waitForFunction(() => document.readyState === "complete");
      await page.waitForTimeout(300); // past the hidden warm-up render
      ms.push(kase === "bar" ? await barDrawn(page) : await firstIdea(page, SESSION_MS, { source: kase === "new" ? "list" : "model", ideas: IDEAS }));
      await page.close();
    }
    out.cases[kase] = { median: Math.round(med(ms)), p10: Math.round(pct(ms, 0.1)), p90: Math.round(pct(ms, 0.9)), all: ms.map((x) => Math.round(x)) };
    console.log(`${kase.padEnd(9)} median ${out.cases[kase].median} ms  (p10 ${out.cases[kase].p10}, p90 ${out.cases[kase].p90})`);
  }
} finally {
  await browser.close();
  server.close();
}
if (JSON_OUT) writeFileSync(JSON_OUT, JSON.stringify(out, null, 2));
