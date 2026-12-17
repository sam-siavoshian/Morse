#!/usr/bin/env node
// Renders every state of the built pages (app/ui: the overlay, the Morse
// window, the parts page) in Playwright's WebKit (the engine of WKWebView and
// WebKitGTK) and in Chromium (WebView2's, and Electron's before it), in light
// and dark, and writes each pair side by side, so a difference between the
// engines is seen before a person sees it. It also checks, in each engine,
// the things a screenshot can't show: the overlay's click-through with the
// host's synthetic mouse moves, its size reports, the composer growing.
//
// The states and their data are app/shots.js's, driven through a stand-in for
// window.morse (dev/bridge-stub.js) instead of Electron's IPC.
//
// "webkit-old" is WebKit made to act like Safari before 26.2 (macOS 13.3 to
// 26.1): no `field-sizing`, so the composer's own fallback is what grows it.
//
//   cd app && bun run build:ui
//   MORSE_PLAYWRIGHT=/path/to/node_modules/playwright node renderer/dev/compare.mjs [out-dir]
//   MORSE_COMPARE=overlay-bar node renderer/dev/compare.mjs          (only the names that contain it)
//
// Playwright isn't a dependency of Morse: point MORSE_PLAYWRIGHT at an install
// that has WebKit and Chromium (bunx playwright install webkit chromium).

import http from "node:http";
import path from "node:path";
import { createRequire } from "node:module";
import { promises as fs, readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

import { stub } from "./bridge-stub.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, "..", "..", "..");
const UI = path.join(ROOT, "app", "ui");
const OUT = path.resolve(process.argv[2] || path.join(ROOT, "app", "renderer", "dev", "out"));
const ONLY = process.env.MORSE_COMPARE || "";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function playwright() {
  const require = createRequire(import.meta.url);
  const tries = [process.env.MORSE_PLAYWRIGHT, "playwright", "playwright-core"].filter(Boolean);
  for (const spec of tries) { try { return require(spec); } catch {} }
  console.error("compare: Playwright not found. Set MORSE_PLAYWRIGHT to its folder (bunx playwright install webkit chromium).");
  process.exit(2);
}
const pw = playwright();

// ---------------------------------------------------------------- serving app/ui as the shell does

// app/shell.js's CSP: the pages must draw under it in every engine.
const CSP = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'none'; base-uri 'none'; form-action 'none'";
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css" };
function serve() {
  const server = http.createServer((req, res) => {
    const name = new URL(req.url, "http://x").pathname.replace(/^\//, "");
    if (!/^(overlay|settings|parts)\.(html|js|css)$/.test(name)) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { "content-type": `${TYPES[path.extname(name)]}; charset=utf-8`, "content-security-policy": CSP, "cache-control": "no-store" });
    res.end(readFileSync(path.join(UI, name)));
  });
  return new Promise((ok) => server.listen(0, "127.0.0.1", () => ok(server)));
}

// ---------------------------------------------------------------- sample data (app/shots.js's)

const { modelList, DEFAULT_MODEL, MARGIN, CREDIT_USD } = await import(pathToFileURL(path.join(ROOT, "src", "agent", "models.js")).href);
const { catalog: planCatalog } = await import(pathToFileURL(path.join(ROOT, "src", "billing", "plans.js")).href);
const CATALOG = { models: modelList(), defaultModel: DEFAULT_MODEL, margin: MARGIN, creditUsd: CREDIT_USD };
const OFFERS = planCatalog();
const SIGNED_OUT = { account: { configured: true, signedIn: false, balance: 87.4, source: "local" }, offers: OFFERS };
const SIGNED_IN = { account: { configured: true, signedIn: true, email: "ada@example.com", plan: "pro", planName: "Pro", status: "active", renews: "2026-12-27T00:00:00Z", balance: 2412.5, source: "account" }, offers: OFFERS };
const SIGNED_IN_NO_PLAN = { account: { ...SIGNED_IN.account, plan: null, planName: null, renews: null, balance: 46 }, offers: OFFERS };
const HOTKEY = "Ctrl+Shift+Space";
// An app icon as the shell sends one (a data: URL).
const ICON = "data:image/svg+xml;base64," + Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="7" fill="#6965db"/><path d="M9 22l6-12 8 12z" fill="#fff"/></svg>').toString("base64");
const TARGET = { name: "Excalidraw", kind: "browser", icon: ICON };
const CAPS = { web: { ok: true }, native: { ok: false }, ui: { ok: true } };
const SETTINGS = { effectiveHotkey: HOTKEY, hotkey: "", model: "auto", backendMode: "auto", transcription: "auto", startAtLogin: true, loginSet: true, reduceMotion: false };
const MODEL_SETTINGS = { ...SETTINGS, model: "gpt-6.2-sol", catalog: CATALOG, credits: { balance: 87.4, spent: 12.6 } };
const REQUEST = "Keep every board I draw and let me search old ones by what’s written on them";
const LONG_REQUEST = "Keep every board I draw on this computer, let me search old ones by the words written on them, show a small Boards button on the toolbar that opens the list, and sort the list by when I last opened each board so the newest is on top";
const MODS = [
  { id: "m1", title: "Board archive", request: "Keep every board I draw and let me search old ones", active: true, parts: [{ kind: "web" }, { kind: "backend", feature: "board-archive" }] },
  { id: "m2", title: "Share to my own server", request: "Share a board as a link that my own server hosts, not theirs", active: true, parts: [{ kind: "web" }, { kind: "backend", feature: "board-share" }] },
  { id: "m3", title: "Weekly board digest", request: "Every Friday, email me what changed on my boards", active: false, parts: [{ kind: "web" }, { kind: "backend", feature: "board-digest" }] },
];
const FEATURES = [
  { id: "board-archive", title: "Board archive", app: "Excalidraw", description: "Saves each board and searches their text", state: "running", stored: "38 MB", permissions: { hosts: [], secrets: [], capabilities: ["kv", "blob"] } },
  { id: "lyrics", title: "Synced lyrics", app: "Spotify", description: "Turns a song’s audio into timed lines", state: "idle", stored: "4 MB", permissions: { hosts: [], secrets: [], capabilities: ["transcribe", "kv"] } },
  { id: "scheduled", title: "Scheduled messages", app: "Slack", description: "Sends the messages you schedule, on time", state: "disabled", stored: "120 kB", permissions: { hosts: ["slack.com"], secrets: ["SLACK_TOKEN"], capabilities: ["jobs", "kv"] } },
  { id: "chat-archive", title: "Conversation archive", app: "Signal", description: "Keeps every conversation, searchable", state: "off", stored: "210 MB", permissions: { hosts: [], secrets: [], capabilities: ["kv", "blob"] } },
];
const step = (titles, now) => ({ type: "plan", steps: titles.map((title, i) => ({ title, state: i < now ? "done" : i === now ? "now" : "next" })) });
const BOARD_STEPS = ["Find how Excalidraw saves a board", "Keep every board on this computer", "Add a Boards button to the toolbar", "Check it on screen"];
const WORKING = [
  { type: "progress", line: "Thinking" }, step(BOARD_STEPS, 0),
  { type: "tool", name: "dossier", label: "Reading how Excalidraw saves a board" }, step(BOARD_STEPS, 1),
  { type: "tool", name: "backend_deploy_feature", label: "Building the board archive server" },
  { type: "progress", line: "Making room for your boards" },
];
const PREVIEW = { type: "preview", summary: "Every board saves as you draw. Find old ones by their words.", mod: { title: "Board archive", parts: [
  { kind: "web", title: "In Excalidraw", summary: "A Boards button on the toolbar." },
  { kind: "backend", feature: "board-archive", title: "Server", summary: "Saves each board and searches its words." },
  { kind: "backend", storage: true, title: "Saved data", summary: "Your boards, on this computer." },
] } };
const KEY_PROVIDERS = [
  { id: "openai", label: "OpenAI", name: "openai_api_key", hint: "Starts with sk-" },
  { id: "anthropic", label: "Anthropic", name: "anthropic_api_key", hint: "Starts with sk-ant-" },
  { id: "gemini", label: "Google Gemini", name: "gemini_api_key" },
  { id: "elevenlabs", label: "ElevenLabs", name: "elevenlabs_api_key" },
];
const SAVED_KEYS = [
  { name: "openai_api_key", provider: "openai", label: "OpenAI key", hint: "…Q7rT", addedAt: Date.UTC(2026, 10, 2), updatedAt: Date.UTC(2026, 10, 2), usedBy: [{ id: "lyrics", title: "Synced lyrics" }, { id: "board-archive", title: "Board archive" }] },
  { name: "elevenlabs_api_key", provider: "elevenlabs", label: "ElevenLabs key", hint: "…m2Kd", addedAt: Date.UTC(2026, 10, 9), updatedAt: Date.UTC(2026, 10, 9), usedBy: [{ id: "read-aloud", title: "Read aloud" }] },
  { name: "weather_api_key", provider: null, label: "weather_api_key", hint: "…88aZ", addedAt: Date.UTC(2026, 10, 20), updatedAt: Date.UTC(2026, 10, 20), usedBy: [] },
];
const OPEN_APPS = [
  { pid: 501, name: "Excalidraw", icon: ICON }, { pid: 502, name: "Figma" }, { pid: 503, name: "Slack" },
  { pid: 504, name: "Spotify" }, { pid: 505, name: "Notes" }, { pid: 506, name: "Visual Studio Code" },
];
const ANSWERS = { "morse:apps": { apps: OPEN_APPS }, "keys:list": { protection: "keychain", keys: SAVED_KEYS, providers: KEY_PROVIDERS }, "settings:set": SETTINGS };
const PARTS = [
  { id: "bar", rect: { x: 24, y: 24, width: 420, height: 56 }, overlay: { title: "Boards", elements: [
    { type: "button", key: "open", label: "Open boards", icon: "open" },
    { type: "button", key: "save", label: "Save", icon: "save", tone: "secondary" },
    { type: "timer", key: "t", mode: "countdown", seconds: 300 },
  ] } },
  { id: "panel", rect: { x: 24, y: 104, width: 320, height: 220 }, overlay: { elements: [
    { type: "panel", key: "p", title: "Board archive", elements: [
      { type: "text", key: "x", text: "38 boards kept. The newest is from today." },
      { type: "toggle", key: "auto", label: "Save as I draw", checked: true },
      { type: "group", key: "g", elements: [{ type: "button", key: "find", label: "Find a board", icon: "search" }, { type: "button", key: "q", label: "Later", tone: "quiet" }] },
      { type: "label", key: "l", text: "On this computer only" },
    ] },
  ] } },
  { id: "web", rect: { x: 368, y: 104, width: 300, height: 180 }, overlay: { mode: "web", title: "Word count", html: "<p style='margin:0;font:14px system-ui'>1,204 words</p>", elements: [] } },
];

// ---------------------------------------------------------------- driving a page

function driver(p) {
  const emit = (c, x) => p.evaluate(([c, x]) => window.__morse.emit(c, x), [c, x]);
  const d = {
    p,
    emit,
    sent: () => p.evaluate(() => window.__morse.sent),
    async open(extra = {}) {
      const { mods = [], ...rest } = extra;
      await emit("morse:open", { target: TARGET, capabilities: CAPS, settings: SETTINGS, sessionId: "shot", ...rest });
      await emit("morse:mods", { mods });
      await sleep(500);
    },
    async events(list) { for (const e of list) { await emit("session.event", { event: e }); await sleep(90); } await sleep(700); },
    async type(text) { await p.keyboard.insertText(text); await sleep(250); },
    async key(k) { await p.keyboard.press(k); await sleep(250); },
    // Press a control by its accessible name, as app/shots.js does.
    async click(name, selector = "button,[role=menuitem],[role=radio]") {
      const ok = await p.evaluate(([want, sel]) => {
        const el = [...document.querySelectorAll(sel)].find((b) => (b.getAttribute("aria-label") || b.textContent || "").trim() === want);
        if (!el) return false; el.click(); return true;
      }, [name, selector]);
      if (!ok) throw new Error(`no control named "${name}"`);
      await sleep(500);
    },
    async openMenu(name) { await p.locator(`[data-slot=menu-trigger][aria-label="${name}"]`).click(); await sleep(900); },
    async settings(s) { await emit("settings:state", s); await sleep(500); },
    async backend(v) { await emit("morse:state", v); await sleep(600); },
    async update(u) { await emit("update:state", u); await sleep(300); },
    async reveal(title) {
      await p.evaluate((t) => [...document.querySelectorAll("h3")].find((h) => h.textContent.trim() === t)?.scrollIntoView({ block: "end" }), title);
      await sleep(300);
    },
    async account(view) {
      await p.evaluate((v) => window.__morse.account(v), view);
      await d.settings(SETTINGS);
      await d.click("Account", "[role=radio],[role=tab],button");
      await emit("account:state", view);
      await sleep(600);
    },
    async fill(name, text) { await p.locator(`[aria-label="${name}"]`).focus(); await d.type(text); },
    async keys(v) { await p.evaluate((v) => window.__morse.answer("keys:list", v), v); },
  };
  return d;
}

const OVERLAY = [
  ["overlay-bar", (o) => o.open()],
  ["overlay-models", (o) => o.open({ settings: MODEL_SETTINGS })],
  ["overlay-models-open", async (o) => { await o.open({ settings: MODEL_SETTINGS }); await o.openMenu("Model"); }],
  ["overlay-models-abliteration", (o) => o.open({ settings: { ...MODEL_SETTINGS, model: "abliterated-model-large-v2" } })],
  ["overlay-bar-typed", async (o) => { await o.open(); await o.type(REQUEST); }],
  ["overlay-bar-long", async (o) => { await o.open({ settings: MODEL_SETTINGS }); await o.type(LONG_REQUEST); }],
  ["overlay-bar-lines", async (o) => { await o.open(); await o.type("First line"); await o.key("Shift+Enter"); await o.type("Second line"); await o.key("Shift+Enter"); await o.type("Third line"); }],
  ["overlay-working", async (o) => { await o.open(); await o.type(REQUEST); await o.key("Enter"); await o.events(WORKING); await sleep(1200); }],
  ["overlay-question", async (o) => { await o.open(); await o.events([...WORKING.slice(0, 2), { type: "question", id: "q1", question: "Save a board on every change, or when you close it?", choices: ["Every change", "When I close it"] }]); }],
  ["overlay-question-text", async (o) => { await o.open(); await o.events([...WORKING.slice(0, 2), { type: "question", id: "q2", question: "What should search look at besides the text on a board?" }]); }],
  ["overlay-permission-feature", async (o) => { await o.open(); await o.events([...WORKING, { type: "permission", id: "p1", permission: { kind: "feature", feature: "Board archive", storage: "Up to 500 MB for your boards.", hosts: ["api.openai.com"], secrets: ["OpenAI API key"] } }]); }],
  ["overlay-permission-saved-key", async (o) => { await o.open(); await o.events([...WORKING, { type: "permission", id: "p3", permission: { kind: "feature", feature: "Read aloud", hosts: ["api.elevenlabs.io"], secrets: ["elevenlabs_api_key", "deepl_key"], saved: ["elevenlabs_api_key"], labels: { elevenlabs_api_key: "ElevenLabs key", deepl_key: "DeepL key" } } }]); }],
  ["overlay-permission-reopen", async (o) => { await o.open(); await o.events([WORKING[0], { type: "permission", id: "p2", permission: { kind: "relaunch" } }]); }],
  ["overlay-preview", async (o) => { await o.open(); await o.events([...WORKING, PREVIEW]); }],
  ["overlay-change", async (o) => { await o.open(); await o.events([...WORKING, PREVIEW]); await o.click("Change"); }],
  ["overlay-error", async (o) => { await o.open(); await o.events([...WORKING.slice(0, 3), { type: "error", message: "Couldn’t wire the archive into Excalidraw", hint: "Excalidraw changed how it saves while Morse worked. Try again.", details: "web_eval: TypeError: Cannot read properties of undefined (reading 'getSceneElements')\n    at board-archive/client.js:41:18" }]); }],
  ["overlay-offline", (o) => o.open({ sessionId: null })],
  ["overlay-done", async (o) => { await o.open(); await o.type("Tell me which of my boards I haven’t opened this year"); await o.key("Enter"); await o.events([WORKING[0], WORKING[1], { type: "done", summary: "Done. 4 boards haven’t been opened this year: they’re listed in Excalidraw’s Open dialog" }]); }],
  ["overlay-reply", async (o) => { await o.open(); await o.type("Add a live timer to the corner"); await o.key("Enter"); await o.events([WORKING[0], { type: "done", summary: "I couldn’t add a live timer to Excalidraw’s top-right corner. Morse can place an overlay there, but it can’t update the display every second with the adapters available" }]); }],
  ["overlay-undone", async (o) => { await o.open(); await o.events([...WORKING, PREVIEW]); await o.click("Undo"); await o.emit("session.event", { event: { type: "reverted" } }); await sleep(500); }],
  ["overlay-mods", async (o) => { await o.open({ mods: MODS }); await o.click("Features in Excalidraw"); }],
  ["overlay-mods-menu", async (o) => { await o.open({ mods: MODS }); await o.click("Features in Excalidraw"); await o.openMenu("More for Board archive"); }],
  ["overlay-mods-remove", async (o) => { await o.open({ mods: MODS }); await o.click("Features in Excalidraw"); await o.openMenu("More for Board archive"); await o.click("Remove", "[role=menuitem]"); }],
  ["overlay-pick", async (o) => { await o.open({ target: {}, sessionId: null, pick: true }); await sleep(400); }],
  ["overlay-pick-search", async (o) => { await o.open({ target: {}, sessionId: null, pick: true }); await sleep(400); await o.type("s"); }],
  ["overlay-switch", async (o) => { await o.open(); await o.click("Excalidraw. Choose another app"); await sleep(400); }],
  ["overlay-mods-empty", async (o) => { await o.open({ mods: [] }); await o.click("Features in Excalidraw"); }],
  ["overlay-add-credits", (o) => o.open({ settings: { ...MODEL_SETTINGS, credits: { balance: 4.2, spent: 95.8 } } })],
  ["overlay-sign-in-for-credits", (o) => o.open({ settings: { ...MODEL_SETTINGS, credits: { balance: 250, needsSignIn: true } } })],
  ["overlay-out-of-credits", async (o) => { await o.open({ settings: { ...MODEL_SETTINGS, credits: { balance: 0 } } }); await o.events([...WORKING.slice(0, 2), { type: "error", code: "out_of_credits", message: "You're out of credits. Add credits in Morse's settings to keep going." }]); }],
];

const KEYS = (keys) => ({ protection: "keychain", keys, providers: KEY_PROVIDERS });
const WINDOW = [
  ["window-welcome", (w) => w.settings({ ...SETTINGS, loginSet: false, startAtLogin: false })],
  ["window-backend", async (w) => { await w.settings(SETTINGS); await w.backend({ backend: { running: true, mode: "docker" }, features: FEATURES }); }],
  ["window-backend-remove", async (w) => { await w.settings(SETTINGS); await w.backend({ backend: { running: true, mode: "docker" }, features: FEATURES }); await w.openMenu("More for Scheduled messages"); await w.click("Remove", "[role=menuitem]"); }],
  ["window-backend-off", async (w) => { await w.settings(SETTINGS); await w.backend({ backend: { running: false }, features: FEATURES.slice(0, 2) }); }],
  ["window-backend-empty", async (w) => { await w.settings(SETTINGS); await w.backend({ backend: { running: true }, features: [] }); }],
  ["window-backend-loading", (w) => w.settings(SETTINGS)],
  ["window-backend-failed", async (w) => { await w.settings(SETTINGS); await sleep(4300); }],
  ["window-keys", async (w) => { await w.keys(KEYS(SAVED_KEYS)); await w.settings(SETTINGS); await w.click("Keys", "[role=radio],[role=tab],button"); await sleep(500); }],
  ["window-keys-empty", async (w) => { await w.keys(KEYS([])); await w.settings(SETTINGS); await w.click("Keys", "[role=radio],[role=tab],button"); await sleep(500); }],
  ["window-keys-file", async (w) => { await w.keys({ ...KEYS(SAVED_KEYS.slice(0, 1)), protection: "file" }); await w.settings(SETTINGS); await w.click("Keys", "[role=radio],[role=tab],button"); await sleep(500); }],
  ["window-settings", async (w) => { await w.settings(SETTINGS); await w.click("Settings", "[role=radio],[role=tab],button"); }],
  ["window-account-signed-out", (w) => w.account(SIGNED_OUT)],
  ["window-account-code-sent", async (w) => { await w.account(SIGNED_OUT); await w.fill("Email", "ada@example.com"); await w.click("Send code"); }],
  ["window-account-signed-in", (w) => w.account(SIGNED_IN)],
  ["window-account-buy", async (w) => { await w.account(SIGNED_IN_NO_PLAN); await w.click("Buy credits"); await sleep(400); }],
  ["window-settings-sharing", async (w) => {
    await w.settings(SETTINGS); await w.click("Settings", "[role=radio],[role=tab],button");
    await w.p.evaluate(() => document.querySelector('[role=switch][aria-label="Share usage and crash reports"]')?.scrollIntoView({ block: "end" }));
    await sleep(300);
  }],
  ["window-settings-update-ready", async (w) => { await w.settings(SETTINGS); await w.update({ version: "2.0.3", state: "ready", next: "2.0.4", percent: null, restartPending: false }); await w.click("Settings", "[role=radio],[role=tab],button"); await w.reveal("Morse 2.0.3"); }],
  ["window-settings-update-current", async (w) => { await w.settings(SETTINGS); await w.update({ version: "2.0.3", state: "up-to-date", next: null, percent: null, restartPending: false }); await w.click("Settings", "[role=radio],[role=tab],button"); await w.reveal("Morse 2.0.3"); }],
];

const PARTS_STATES = [
  ["parts", async (x) => { await x.emit("morse:parts", { parts: PARTS }); await sleep(600); }],
  ["parts-result", async (x) => { await x.emit("morse:parts", { parts: PARTS }); await sleep(300); await x.emit("parts:result", { id: "bar", key: "open", ok: false, error: "Excalidraw didn't answer" }); await sleep(400); }],
];

const PAGES = [
  { page: "overlay", size: { width: 760, height: 640 }, transparent: true, states: OVERLAY },
  { page: "settings", size: { width: 720, height: 600 }, transparent: false, states: WINDOW },
  { page: "parts", size: { width: 700, height: 360 }, transparent: true, states: PARTS_STATES },
];

// WebKit as Safari 16.4 to 26.1 draws it: no field-sizing.
function oldSafari() {
  const real = CSS.supports.bind(CSS);
  CSS.supports = (a, b) => (/field-sizing/.test(String(a)) ? false : b === undefined ? real(a) : real(a, b));
  const add = () => { const s = document.createElement("style"); s.textContent = "textarea{field-sizing:fixed!important}"; document.head.append(s); };
  if (document.head) add(); else document.addEventListener("DOMContentLoaded", add, { once: true });
}

// The page has mounted and told the shell (morse:ready, settings:ready, parts:ready).
const ready = (p) => p.waitForFunction(() => window.__morse.sent.some(([c]) => /:ready$/.test(c)));

async function settle(p) {
  await p.evaluate(() => Promise.race([
    Promise.all(document.getAnimations().filter((a) => a.playState === "running" && a.effect?.getTiming?.().iterations !== Infinity).map((a) => a.finished.catch(() => {}))),
    new Promise((r) => setTimeout(r, 1500)),
  ]).then(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))));
}

// ---------------------------------------------------------------- checks a screenshot can't show

const checks = [];
function check(engine, name, ok, detail = "") { checks.push({ engine, name, ok, detail }); }

async function behaviour(engine, browser, base, legacy) {
  // Chromium asks for the clipboard as a permission; WebKit allows it to a press in a secure context.
  const ctx = await browser.newContext({ viewport: { width: 760, height: 640 }, ...(engine === "chromium" ? { permissions: ["clipboard-read", "clipboard-write"] } : {}) });
  const p = await ctx.newPage();
  const errors = [];
  p.on("pageerror", (e) => errors.push(e.message));
  await p.addInitScript(stub, ANSWERS);
  if (legacy) await p.addInitScript(oldSafari);
  await p.goto(`${base}/overlay.html?theme=light`);
  await ready(p);
  const o = driver(p);
  await o.open();
  await settle(p);
  const interactive = async () => (await o.sent()).filter(([c]) => c === "morse:interactive").map(([, v]) => v.on);
  // The host's forwarded moves: synthetic (isTrusted false) mousemove, then mouseout on leaving, no pointer events.
  const move = (x, y) => p.evaluate(([x, y]) => {
    const t = document.elementFromPoint(x, y) || document.documentElement;
    t.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y, view: window }));
  }, [x, y]);
  const card = await p.locator("[role=dialog]").boundingBox();
  await move(card.x + card.width / 2, card.y + 20);
  await move(10, 10);
  await move(card.x + card.width / 2, card.y + 20);
  await p.evaluate(() => document.documentElement.dispatchEvent(new MouseEvent("mouseout", { bubbles: true, relatedTarget: null, view: window })));
  const seen = await interactive();
  check(engine, "click-through follows the host's synthetic mouse moves", JSON.stringify(seen) === "[true,false,true,false]", JSON.stringify(seen));
  // The same with a real mouse (the window taking the pointer).
  await p.mouse.move(5, 5);
  await p.mouse.move(card.x + card.width / 2, card.y + 20);
  const real = (await interactive()).slice(seen.length);
  check(engine, "click-through follows a real mouse", real.at(-1) === true, JSON.stringify(real));
  // The window follows the card's height.
  const size = (await o.sent()).filter(([c]) => c === "morse:size").at(-1)?.[1];
  check(engine, "reports the card's height", !!size && size.height > 100 && size.height <= 640, JSON.stringify(size));
  // The composer grows with what is typed, up to its cap, and shrinks back.
  const prompt = p.locator("[data-slot=composer-prompt]");
  const h0 = (await prompt.boundingBox()).height;
  await o.type(LONG_REQUEST);
  const h1 = (await prompt.boundingBox()).height;
  await o.type(` ${LONG_REQUEST} ${LONG_REQUEST} ${LONG_REQUEST} ${LONG_REQUEST}`);
  const h2 = (await prompt.boundingBox()).height;
  const capped = await prompt.evaluate((el) => el.scrollHeight > el.clientHeight);
  await prompt.evaluate((el) => el.select()); await p.keyboard.press("Backspace"); await sleep(200);
  const h3 = (await prompt.boundingBox()).height;
  check(engine, "composer grows with the text", h1 > h0 + 20, `${h0} -> ${h1}`);
  check(engine, "composer stops at its cap and scrolls", h2 >= h1 && capped, `${h2}, scrolls: ${capped}`);
  check(engine, "composer shrinks back when emptied", Math.abs(h3 - h0) < 1, `${h3} vs ${h0}`);
  const after = (await o.sent()).filter(([c]) => c === "morse:size").at(-1)?.[1];
  check(engine, "window height follows the composer", !!after && Math.abs(after.height - size.height) <= 1, `${JSON.stringify(size)} -> ${JSON.stringify(after)}`);
  check(engine, "no page errors", errors.length === 0, errors.join(" | "));
  // The overlay's page has no ground: a transparent window shows the app below.
  const ground = await p.evaluate(() => [getComputedStyle(document.documentElement).backgroundColor, getComputedStyle(document.body).backgroundColor, getComputedStyle(document.body).backgroundImage]);
  check(engine, "overlay page is transparent", ground[0] === "rgba(0, 0, 0, 0)" && ground[1] === "rgba(0, 0, 0, 0)" && ground[2] === "none", JSON.stringify(ground));
  // An error's "Copy details" writes the clipboard from the page (the kit's
  // ProblemCard): it needs a secure context and the press's user activation.
  await o.emit("session.event", { event: { type: "error", message: "Couldn’t wire it", details: "web_eval: TypeError at client.js:41:18" } });
  await sleep(600);
  await p.getByRole("button", { name: "Details" }).click();
  await sleep(400);
  const copy = p.locator("[data-slot=copy-details]");
  if (await copy.count()) {
    await copy.click();
    await sleep(300);
    const said = (await copy.innerText()).trim();
    check(engine, "Copy details copies (secure context: " + (await p.evaluate(() => window.isSecureContext)) + ")", said === "Copied", said);
  } else check(engine, "error card shows Copy details", false, "no copy button");
  await ctx.close();
}

// While the composer is empty its placeholder types ideas; the box fits them
// as field-sizing does (on a narrow overlay a long idea takes two lines).
// The page's clock is Playwright's here, and the ideas' order fixed, so each
// engine shows the same idea at the same moment.
async function placeholderHeights(browser, base, legacy) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 640 } });
  const p = await ctx.newPage();
  await p.clock.install({ time: new Date("2026-12-16T10:00:00Z") });
  await p.addInitScript(() => { Math.random = () => 0.5; });
  await p.addInitScript(stub, ANSWERS);
  if (legacy) await p.addInitScript(oldSafari);
  await p.goto(`${base}/overlay.html?theme=light`);
  await p.clock.runFor(500);
  await ready(p);
  await p.evaluate((x) => window.__morse.emit("morse:open", x), { target: { name: "Visual Studio Code" }, capabilities: CAPS, settings: SETTINGS, sessionId: "shot" });
  const seen = [];
  for (let t = 0; t < 30000; t += 400) {
    await p.clock.runFor(400);
    seen.push(await p.locator("[data-slot=composer-prompt]").evaluate((el) => [el.placeholder, Math.round(el.getBoundingClientRect().height)]));
  }
  await ctx.close();
  return seen;
}

// ---------------------------------------------------------------- side by side

async function sideBySide(compositor, name, shots) {
  const data = shots.map(({ label, png }) => ({ label, src: `data:image/png;base64,${png.toString("base64")}` }));
  const out = await compositor.evaluate(async (data) => {
    const load = (src) => new Promise((ok, no) => { const i = new Image(); i.onload = () => ok(i); i.onerror = no; i.src = src; });
    const imgs = await Promise.all(data.map((d) => load(d.src)));
    const gap = 24, head = 44, w = Math.max(...imgs.map((i) => i.width)), h = Math.max(...imgs.map((i) => i.height));
    const c = document.createElement("canvas");
    c.width = imgs.length * w + (imgs.length + 1) * gap; c.height = h + head + gap;
    const g = c.getContext("2d");
    g.fillStyle = "#777"; g.fillRect(0, 0, c.width, c.height);
    // A checkerboard under each shot: a page that paints its own ground hides it.
    const tile = document.createElement("canvas"); tile.width = tile.height = 32;
    const tg = tile.getContext("2d"); tg.fillStyle = "#cfd4dc"; tg.fillRect(0, 0, 32, 32); tg.fillStyle = "#9aa3b0"; tg.fillRect(0, 0, 16, 16); tg.fillRect(16, 16, 16, 16);
    const pattern = g.createPattern(tile, "repeat");
    imgs.forEach((img, k) => {
      const x = gap + k * (w + gap);
      g.fillStyle = "#fff"; g.font = "bold 22px system-ui"; g.fillText(data[k].label, x, 30);
      g.fillStyle = pattern; g.fillRect(x, head, img.width, img.height);
      g.drawImage(img, x, head);
    });
    // How much of the pair differs (more than a little, per pixel): a pointer for where to look.
    const px = (img) => { const t = document.createElement("canvas"); t.width = w; t.height = h; const tg = t.getContext("2d"); tg.drawImage(img, 0, 0); return tg.getImageData(0, 0, w, h).data; };
    const a = px(imgs[0]), b = px(imgs[1]);
    let diff = 0;
    for (let i = 0; i < a.length; i += 4) if (Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]) + Math.abs(a[i + 3] - b[i + 3]) > 96) diff++;
    return { url: c.toDataURL("image/png"), diff: diff / (w * h) };
  }, data);
  await fs.writeFile(path.join(OUT, `${name}.png`), Buffer.from(out.url.split(",")[1], "base64"));
  return out.diff;
}

// ---------------------------------------------------------------- run

async function run() {
  await fs.mkdir(OUT, { recursive: true });
  const server = await serve();
  const base = `http://127.0.0.1:${server.address().port}`;
  const engines = { chromium: await pw.chromium.launch(), webkit: await pw.webkit.launch() };
  const compositor = await (await engines.chromium.newContext()).newPage();
  const report = [];
  try {
    for (const [engine, browser] of Object.entries(engines)) await behaviour(engine, browser, base, false);
    await behaviour("webkit-old", engines.webkit, base, true);
    if (!ONLY || "placeholder".includes(ONLY)) {
      // Each idea's height, as each engine fits it (by text: the engines' timers needn't line up).
      const byText = (list) => Object.fromEntries(list.filter(([t]) => t).map(([t, h]) => [t, h]));
      const want = byText(await placeholderHeights(engines.chromium, base, false));
      const native = byText(await placeholderHeights(engines.webkit, base, false));
      const old = byText(await placeholderHeights(engines.webkit, base, true));
      const rows = Object.keys(want).filter((t) => t in native && t in old).map((t) => [t, want[t], native[t], old[t]]);
      const twoLines = rows.filter(([, c]) => c > 48);
      console.log("\nPlaceholder heights (chromium, webkit, webkit-old), the ideas that wrap:");
      for (const r of twoLines.slice(0, 6)) console.log(`  ${r.slice(1).join(", ")}  ${r[0]}`);
      for (const [label, k] of [["webkit", 2], ["webkit-old", 3]]) {
        const off = rows.filter((r) => Math.abs(r[1] - r[k]) > 1);
        check(label, `composer fits its placeholder as Chromium does (${twoLines.length} of ${rows.length} ideas wrap)`, rows.length >= 3 && twoLines.length > 0 && off.length === 0, JSON.stringify(off.slice(0, 3)));
      }
    }
    for (const { page, size, transparent, states } of PAGES) {
      for (const [name, act] of states) {
        if (!name.includes(ONLY)) continue;
        for (const theme of ["light", "dark"]) {
          const columns = [["chromium", engines.chromium, false], ["webkit", engines.webkit, false]];
          if (page === "overlay" && /bar|change|models|credits/.test(name)) columns.push(["webkit-old", engines.webkit, true]);
          const shots = [];
          for (const [label, browser, legacy] of columns) {
            const ctx = await browser.newContext({ viewport: size, deviceScaleFactor: 2, colorScheme: theme, reducedMotion: "no-preference" });
            const p = await ctx.newPage();
            const errors = [];
            p.on("pageerror", (e) => errors.push(e.message));
            await p.addInitScript(stub, ANSWERS);
            if (legacy) await p.addInitScript(oldSafari);
            await p.goto(`${base}/${page}.html?theme=${theme}`);
            await ready(p);
            await sleep(300);
            await act(driver(p));
            await settle(p);
            await sleep(200);
            shots.push({ label, png: await p.screenshot({ omitBackground: transparent }) });
            if (errors.length) check(label, `${name}-${theme}: no page errors`, false, errors.join(" | "));
            await ctx.close();
          }
          const diff = await sideBySide(compositor, `${name}-${theme}`, shots);
          report.push([`${name}-${theme}`, diff]);
          console.log(`  ${name}-${theme}.png  ${(diff * 100).toFixed(2)}% differs`);
        }
      }
    }
  } finally {
    for (const b of Object.values(engines)) await b.close();
    server.close();
  }
  console.log("\nChecks:");
  for (const c of checks) console.log(`  ${c.ok ? "ok  " : "FAIL"} ${c.engine.padEnd(10)} ${c.name}${c.ok ? "" : `: ${c.detail}`}`);
  await fs.writeFile(path.join(OUT, "report.json"), JSON.stringify({ checks, diffs: report }, null, 2));
  console.log(`\nWrote ${report.length} pairs to ${OUT}`);
  if (checks.some((c) => !c.ok)) process.exitCode = 1;
}

await run();
