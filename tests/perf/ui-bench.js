#!/usr/bin/env node
// How fast the overlay draws, in a real browser engine, from the built pages
// in <root>/app/ui (build them first: `bun run build:ui` in app/). Opens a
// headless browser, so run it on a test machine, not the one you're using.
//
//   node tests/perf/ui-bench.js [--root <checkout>] [--engine chromium|webkit] [--json out.json]
//
// What it measures, each the median of many runs:
// - open: from the shell's morse:open to the bar laid out, and to its first frame.
// - idle: what the page does per second with the bar open and nobody touching
//   it (the placeholder typing its ideas), and while a run is working. Chromium
//   only (DevTools' own counters of main-thread time, style and layout).
// - hover: the style and layout work one pointer move onto a control costs.
// - events: 300 of the agent's progress events, each in its own task.
// - pointer: the click-through pointer the native host forwards (forward.rs),
//   one mousemove at a resting pointer, as the page handles it.
// - load: the page's script and stylesheet, and the time to morse:ready.
// Playwright comes from the usual places or MORSE_PLAYWRIGHT (a path to it).

import { createRequire } from "node:module";
import http from "node:http";
import path from "node:path";
import { readFileSync, writeFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";

const argv = process.argv.slice(2);
const opt = (k, d) => { const i = argv.indexOf(`--${k}`); return i < 0 ? d : argv[i + 1]; };
const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(opt("root", path.join(HERE, "..", "..")));
const UI = path.join(ROOT, "app", "ui");
const ENGINE = opt("engine", "chromium");
const JSON_OUT = opt("json");

const require = createRequire(import.meta.url);
function playwright() {
  for (const spec of [process.env.MORSE_PLAYWRIGHT, "playwright", "playwright-core"].filter(Boolean)) {
    try { return require(spec); } catch {}
  }
  console.error("ui-bench: playwright isn't installed (set MORSE_PLAYWRIGHT to its path)");
  process.exit(2);
}

const med = (xs) => { const s = [...xs].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; };
const p90 = (xs) => { const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(s.length * 0.9))]; };

function serve() {
  const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css" };
  const server = http.createServer((req, res) => {
    const name = new URL(req.url, "http://x").pathname.replace(/^\//, "");
    if (!/^(overlay|settings|parts)\.(html|js|css)$/.test(name)) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { "content-type": types[path.extname(name)], "content-security-policy": "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'" });
    res.end(readFileSync(path.join(UI, name)));
  });
  return new Promise((ok) => server.listen(0, "127.0.0.1", () => ok(server)));
}

// window.morse as preload.cjs exposes it; records what the page sends.
function bridge() {
  const ls = {};
  window.__sent = [];
  window.__t0 = performance.now();
  window.morse = {
    platform: "linux",
    on(c, f) { (ls[c] ||= []).push(f); return () => { ls[c] = ls[c].filter((x) => x !== f); }; },
    send(c, p) { window.__sent.push([c, p ?? null, performance.now()]); },
    invoke(c, p) {
      window.__sent.push([c, p ?? null, performance.now()]);
      // The empty box's ideas, as the shell hands them over (morse:ideas), so the bench sees it type.
      if (c === "morse:ideas") return Promise.resolve({ source: "list", ideas: ["Explain any failed command in plain words and suggest the fix", "Show which files a command changed when it finishes", "Copy the last command's output with one shortcut"] });
      return Promise.resolve({ apps: [] });
    },
  };
  window.__emit = (c, p) => (ls[c] || []).forEach((f) => f(p));
}

const SETTINGS = {
  effectiveHotkey: "Ctrl+Shift+Space",
  catalog: { models: [
    { id: "a", provider: "openai", providerName: "OpenAI", label: "GPT", tier: "top", available: true, credits: null, note: "Best" },
    { id: "b", provider: "openai", providerName: "OpenAI", label: "GPT mini", tier: "fast", available: true, credits: null, note: "Quick" },
  ], defaultModel: "a" },
  credits: { balance: 50 },
};
const OPEN = { target: { name: "Ghostty" }, capabilities: {}, settings: SETTINGS, sessionId: "s1" };
const MODS = { mods: Array.from({ length: 6 }, (_, i) => ({ id: `m${i}`, title: `Feature ${i}`, active: i % 2 === 0, parts: [{ kind: i % 3 ? "web" : "backend" }] })) };

async function main() {
  const pw = playwright();
  const browser = await pw[ENGINE].launch();
  const server = await serve();
  const url = `http://127.0.0.1:${server.address().port}/overlay.html?theme=light`;
  const out = { engine: ENGINE, root: ROOT };

  const fresh = async () => {
    const page = await browser.newPage({ viewport: { width: 760, height: 640 } });
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.addInitScript(bridge);
    await page.goto(url);
    await page.waitForFunction(() => window.__sent.some(([c]) => c === "morse:ready"));
    const cdp = ENGINE === "chromium" ? await page.context().newCDPSession(page) : null;
    if (cdp) await cdp.send("Performance.enable");
    const metrics = async () => {
      if (!cdp) return null;
      const { metrics: m } = await cdp.send("Performance.getMetrics");
      return Object.fromEntries(m.map((x) => [x.name, x.value]));
    };
    return { page, errors, metrics };
  };
  const delta = (a, b, per = 1) => a && b && ({
    taskMs: ((b.TaskDuration - a.TaskDuration) * 1000) / per,
    scriptMs: ((b.ScriptDuration - a.ScriptDuration) * 1000) / per,
    styleMs: ((b.RecalcStyleDuration - a.RecalcStyleDuration) * 1000) / per,
    layoutMs: ((b.LayoutDuration - a.LayoutDuration) * 1000) / per,
    styles: (b.RecalcStyleCount - a.RecalcStyleCount) / per,
    layouts: (b.LayoutCount - a.LayoutCount) / per,
  });

  // ------------------------------------------------ load
  {
    const loads = [];
    for (let i = 0; i < 8; i++) {
      const { page } = await fresh();
      loads.push(await page.evaluate(() => window.__sent.find(([c]) => c === "morse:ready")[2] - window.__t0));
      const rules = await page.evaluate(() => [...document.styleSheets].reduce((n, s) => { try { return n + s.cssRules.length; } catch { return n; } }, 0));
      out.cssRules = rules;
      await page.close();
    }
    out.load = { readyMs: med(loads), jsKB: statSync(path.join(UI, "overlay.js")).size / 1024, cssKB: statSync(path.join(UI, "overlay.css")).size / 1024 };
  }

  const { page, errors, metrics } = await fresh();
  // Let the warm-up come and go first, as it does in the app.
  await page.waitForTimeout(2600);

  // ------------------------------------------------ open
  {
    const laid = [], painted = [];
    for (let i = 0; i < 40; i++) {
      const [a, b] = await page.evaluate(async (open) => {
        const t0 = performance.now();
        window.__emit("morse:open", open);
        await new Promise((r) => {
          const done = () => { const d = document.querySelector("[role=dialog] textarea"); if (d) { d.getBoundingClientRect(); mo.disconnect(); r(); } };
          const mo = new MutationObserver(done);
          mo.observe(document.body, { childList: true, subtree: true });
          done();
        });
        const t1 = performance.now();
        await new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));
        const t2 = performance.now();
        window.__emit("morse:hide");
        await new Promise((r) => setTimeout(r, 60));
        return [t1 - t0, t2 - t0];
      }, OPEN);
      laid.push(a); painted.push(b);
    }
    out.open = { laidMs: med(laid), laidP90: p90(laid), frameMs: med(painted) };
  }

  // ------------------------------------------------ idle, the bar open
  await page.evaluate((open) => window.__emit("morse:open", open), OPEN);
  await page.waitForSelector("[role=dialog] textarea");
  await page.mouse.move(5, 5); // the pointer rests away from the card
  await page.waitForTimeout(800);
  {
    const writes = await page.evaluate(async () => {
      let n = 0;
      const mo = new MutationObserver((rs) => { n += rs.length; });
      mo.observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true });
      await new Promise((r) => setTimeout(r, 4000));
      mo.disconnect();
      return n / 4;
    });
    const a = await metrics();
    await page.waitForTimeout(6000);
    const b = await metrics();
    out.idleBar = { domWritesPerSec: writes, ...(delta(a, b, 6) || {}) };
  }

  // ------------------------------------------------ hover: every control on the bar and the features list
  {
    const sync = [], cdpPer = [];
    for (const screen of ["bar", "mods"]) {
      if (screen === "mods") {
        await page.evaluate((m) => { window.__emit("morse:mods", m); window.__emit("morse:show-mods", m); }, MODS);
        await page.waitForTimeout(500);
      }
      await page.evaluate(() => {
        window.__hover = [];
        document.addEventListener("mouseover", (e) => {
          const t0 = performance.now();
          const el = e.target instanceof Element ? e.target : null;
          if (!el) return;
          // The hover state is in place before mouseover: its style and layout, now.
          void getComputedStyle(el).backgroundColor;
          void document.body.offsetHeight;
          window.__hover.push(performance.now() - t0);
        }, true);
      });
      const boxes = await page.evaluate(() => [...document.querySelectorAll("[role=dialog] button, [role=dialog] [role=switch]")]
        .map((b) => b.getBoundingClientRect()).filter((r) => r.width > 0).map((r) => [r.x + r.width / 2, r.y + r.height / 2]));
      const a = await metrics();
      let moves = 0;
      for (let round = 0; round < 6; round++) {
        for (const [x, y] of boxes) { await page.mouse.move(x, y); await page.mouse.move(5, 5); moves += 2; }
      }
      await page.waitForTimeout(300);
      const b = await metrics();
      sync.push(...(await page.evaluate(() => window.__hover)));
      if (a) cdpPer.push(delta(a, b, moves));
    }
    out.hover = { syncMs: med(sync), syncP90: p90(sync), ...(cdpPer.length ? { perMove: { styleMs: med(cdpPer.map((d) => d.styleMs)), layoutMs: med(cdpPer.map((d) => d.layoutMs)), taskMs: med(cdpPer.map((d) => d.taskMs)) } } : {}) };
  }

  // ------------------------------------------------ events: a run's progress
  {
    await page.evaluate((open) => { window.__emit("morse:hide"); window.__emit("morse:open", open); }, OPEN);
    await page.waitForSelector("[role=dialog] textarea");
    const a = await metrics();
    const ms = await page.evaluate(async () => {
      window.__emit("session.event", { event: { type: "plan", steps: [1, 2, 3, 4, 5].map((i) => ({ title: `Step ${i}`, state: i === 1 ? "now" : "next" })) } });
      const t0 = performance.now();
      for (let i = 0; i < 300; i++) {
        window.__emit("session.event", { event: { type: "tool", label: `Reading file ${i}` } });
        await new Promise((r) => setTimeout(r, 0));
      }
      await new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));
      return performance.now() - t0;
    });
    const b = await metrics();
    out.events = { per300Ms: ms, ...(delta(a, b) || {}) };
  }

  // ------------------------------------------------ idle while working
  {
    await page.waitForTimeout(800);
    const a = await metrics();
    await page.waitForTimeout(5000);
    const b = await metrics();
    out.idleWorking = delta(a, b, 5) || {};
  }

  // ------------------------------------------------ the forwarded pointer (forward.rs move_js), resting over the app
  {
    await page.evaluate(() => window.__emit("morse:hide"));
    await page.evaluate((open) => window.__emit("morse:open", open), OPEN);
    await page.waitForSelector("[role=dialog] textarea");
    const per = await page.evaluate(async () => {
      // The script forward.rs evaluates every 16 ms, as a function (the page's CSP has no eval).
      const move = (x, y) => { const w = window, d = document, s = w.__morsePointer || (w.__morsePointer = { el: null }); const el = d.elementFromPoint(x, y) || d.documentElement; const o = { clientX: x, clientY: y, screenX: x, screenY: y, bubbles: true, cancelable: true, composed: true, view: w }; if (s.el !== el) { if (s.el && s.el.isConnected) s.el.dispatchEvent(new MouseEvent("mouseout", Object.assign({ relatedTarget: el }, o))); el.dispatchEvent(new MouseEvent("mouseover", Object.assign({ relatedTarget: s.el }, o))); s.el = el; } el.dispatchEvent(new MouseEvent("mousemove", o)); };
      const ts = [];
      for (let i = 0; i < 200; i++) {
        const t0 = performance.now(); move(10, 10); ts.push(performance.now() - t0);
        await new Promise((r) => setTimeout(r, 16));
      }
      ts.sort((a, b) => a - b);
      return ts[100];
    });
    out.pointer = { perTickMs: per };
  }

  out.errors = errors;
  await browser.close();
  server.close();
  if (JSON_OUT) writeFileSync(JSON_OUT, JSON.stringify(out, null, 2));
  console.log(JSON.stringify(out, null, 2));
}

main().catch((e) => { console.error(e); process.exit(1); });
