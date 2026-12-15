// The renderer: the overlay and the Morse window, as built into app/ui from
// app/renderer (React + the owner's design system). Each page runs in a real
// Chromium with a stand-in for the preload bridge (window.morse), and the test
// drives it the way the shell and a person do: the shell's messages in, keys
// and presses, and checks what is drawn and which IPC calls come out.
// Skips cleanly when playwright/Chromium aren't available.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import http from "node:http";
import path from "node:path";
import { promises as fs, readFileSync, existsSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

const require = createRequire(import.meta.url);
const APP = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "app");
const UI = path.join(APP, "ui");
const SRC = path.join(APP, "renderer", "src");
const PAGES = ["overlay", "settings", "parts"];
const SERVED = PAGES.flatMap((p) => [`${p}.html`, `${p}.js`, `${p}.css`]);

function loadChromium() {
  for (const spec of ["playwright", "playwright-core", "/opt/node-tools/node_modules/playwright/index.js"]) {
    try { return require(spec).chromium; } catch {}
  }
  return null;
}

// ---------------------------------------------------------------- the build and the source

test("app/ui holds exactly the files the shell serves, built from app/renderer", async () => {
  assert.deepEqual((await fs.readdir(UI)).sort(), [...SERVED].sort());
  for (const page of PAGES) {
    const html = readFileSync(path.join(UI, `${page}.html`), "utf8");
    // One script and one stylesheet, from the page's own origin (the CSP allows only 'self').
    assert.match(html, new RegExp(`<script type="module"[^>]*src="/${page}.js"`));
    assert.match(html, new RegExp(`<link rel="stylesheet"[^>]*href="/${page}.css"`));
    assert.doesNotMatch(html, /<script>(?!<\/script>)|<style>/, "no inline script or style");
    const js = readFileSync(path.join(UI, `${page}.js`), "utf8");
    assert.doesNotMatch(js, /import\(|from"\.\/|from "\.\//, "no chunks to fetch");
  }
  // The kit's tokens and its reduced motion come with the stylesheet.
  const css = readFileSync(path.join(UI, "overlay.css"), "utf8");
  assert.match(css, /data-theme/);
  assert.match(css, /--motion-enter/);
  assert.match(css, /prefers-reduced-motion/);
  // Electron 33 crashes on a keyframe whose scale is a calc(); the build rewrites them.
  for (const block of css.match(/@keyframes[^{]*\{(?:[^{}]*\{[^{}]*\})*[^{}]*\}/g) || []) assert.doesNotMatch(block, /(^|[;{])scale:calc\(/, block);
});

test("the renderer's source passes the design system's check, and speaks plain words", async () => {
  const files = [];
  const walk = async (dir) => { for (const e of await fs.readdir(dir, { withFileTypes: true })) { const p = path.join(dir, e.name); if (e.isDirectory()) await walk(p); else files.push(p); } };
  await walk(SRC);
  const check = path.join(APP, "renderer", "node_modules", "@sam", "design-system", "check", "kit-check.mjs");
  if (existsSync(check)) {
    const { scan } = await import(pathToFileURL(check).href);
    if (typeof scan === "function") {
      const found = scan({ roots: ["src"], cwd: path.join(APP, "renderer") });
      const list = found.offences || [];
      assert.equal(list.length, 0, JSON.stringify(list.slice(0, 5)));
    }
  }
  const text = files.filter((f) => /\.tsx?$/.test(f)).map((f) => readFileSync(f, "utf8")).join("\n");
  // What the person reads: no mechanism words, no hand-made controls, the voice's rules.
  const strings = [...text.matchAll(/"([^"\n]{3,})"|`([^`\n]{3,})`|>([^<>{}\n]{3,})</g)].map((m) => m[1] || m[2] || m[3]).join("\n");
  for (const word of [/\bCDP\b/, /\binject/i, /\bhook\b/i, /\bsorry\b/i, /\bplease\b/i, /\bsuccessfully\b/i, /!\s*$/m]) assert.ok(!word.test(strings), `copy avoids ${word}`);
  assert.doesNotMatch(text, /<button\b|<input\b|<textarea\b/, "controls come from the kit");
});

test("the overlay's model: steps, done with and without a change, undo and stop", async () => {
  const { initial, reduce, stepOf, stepStates } = await import(pathToFileURL(path.join(SRC, "overlay", "model.ts")).href);
  let s = reduce(initial, { type: "open", target: { name: "Spotify" }, sessionId: "s1", settings: {} });
  assert.equal(s.screen, "bar"); assert.equal(s.offline, false);
  assert.equal(reduce(initial, { type: "open", sessionId: null }).offline, true);
  s = reduce(s, { type: "submit", text: "Add synced lyrics", now: 0 });
  assert.equal(s.screen, "working");
  s = reduce(s, { type: "event", event: { type: "tool", name: "backend_deploy_feature", label: "Writing lyrics" } });
  assert.deepEqual(stepStates(s.reached), { read: "done", backend: "now", storage: "next", wire: "next", check: "next" });
  assert.equal(stepOf({ type: "progress", line: "Making a table for lyrics" }), "storage");
  assert.equal(stepOf({ type: "tool", name: "dossier" }), "read");
  assert.equal(reduce(s, { type: "event", event: { type: "done", summary: "x", mod: { title: "Lyrics" } } }).screen, "preview");
  const nothing = reduce(s, { type: "event", event: { type: "done", summary: "Done" } });
  assert.equal(nothing.screen, "bar"); assert.match(nothing.notice.text, /Nothing to keep/);
  assert.match(reduce(s, { type: "event", event: { type: "reverted", warning: "Reopen Spotify to finish undoing." } }).notice.text, /Reopen/);
  assert.equal(reduce(s, { type: "event", event: { type: "kept", mod: {} } }).screen, "closed");
});

// ---------------------------------------------------------------- in Chromium

function serve() {
  const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css" };
  const server = http.createServer((req, res) => {
    const name = new URL(req.url, "http://x").pathname.replace(/^\//, "");
    if (!SERVED.includes(name)) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { "content-type": types[path.extname(name)], "content-security-policy": "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'" });
    res.end(readFileSync(path.join(UI, name)));
  });
  return new Promise((ok) => server.listen(0, "127.0.0.1", () => ok(server)));
}

// window.morse as preload.cjs exposes it: on, send, invoke, platform. It records what the page sends.
function bridge() {
  const ls = {};
  window.__sent = [];
  window.morse = {
    platform: "linux",
    on(c, f) { (ls[c] ||= []).push(f); return () => { ls[c] = ls[c].filter((x) => x !== f); }; },
    send(c, p) { window.__sent.push([c, p ?? null]); },
    invoke(c, p) { window.__sent.push([c, p ?? null]); return Promise.resolve({ ...(window.__settings || {}), ...p }); },
  };
  window.__emit = (c, p) => (ls[c] || []).forEach((f) => f(p));
}

async function withPage(t, page, fn) {
  const chromium = loadChromium();
  if (!chromium) return t.skip("playwright/Chromium not available");
  let browser;
  try { browser = await chromium.launch(); } catch (e) { return t.skip(`Chromium won't start: ${e.message.split("\n")[0]}`); }
  const server = await serve();
  try {
    const p = await browser.newPage({ viewport: page === "overlay" ? { width: 760, height: 640 } : { width: 720, height: 600 } });
    const errors = [];
    p.on("pageerror", (e) => errors.push(e.message));
    await p.addInitScript(bridge);
    await p.goto(`http://127.0.0.1:${server.address().port}/${page}.html?theme=light`);
    const api = {
      p,
      emit: (c, x) => p.evaluate(([c, x]) => window.__emit(c, x), [c, x]),
      event: (e) => p.evaluate((e) => window.__emit("session.event", { event: e }), e),
      sent: () => p.evaluate(() => window.__sent),
      last: async (c) => (await p.evaluate(() => window.__sent)).filter(([x]) => x === c).at(-1)?.[1],
      text: () => p.evaluate(() => document.body.innerText),
    };
    await fn(api);
    assert.deepEqual(errors, [], "no errors on the page");
  } finally {
    await browser.close();
    server.close();
  }
}

// Words a person shouldn't have to know: the machinery's names.
const JARGON = /\bbackend\b|\bdeploy|\bagent\b|\bruntime\b|\bmods?\b|\bpreview\b|capabilit|instrument/i;

const open = (o, extra = {}) => o.emit("morse:open", { target: { name: "Spotify" }, capabilities: {}, settings: { effectiveHotkey: "Ctrl+Shift+Space" }, sessionId: "s1", ...extra });

test("overlay: the bar, typed with the keyboard, sends the request", async (t) => {
  await withPage(t, "overlay", async (o) => {
    assert.ok((await o.sent()).some(([c]) => c === "morse:ready"));
    assert.equal(await o.p.locator("[role=dialog]").count(), 0, "nothing drawn until the shell opens it");
    await open(o);
    await o.emit("morse:mods", { mods: [] });
    const dialog = o.p.getByRole("dialog", { name: "Morse in Spotify" });
    await dialog.waitFor();
    const prompt = o.p.getByRole("textbox", { name: "What do you want in Spotify?" });
    assert.ok(await prompt.evaluate((el) => el === document.activeElement), "the prompt has the focus");
    assert.ok(await o.p.getByRole("button", { name: "Send" }).isDisabled());
    await o.p.keyboard.type("Add synced lyrics to songs that don’t have any");
    await o.p.keyboard.press("Shift+Enter");
    assert.equal(await o.last("morse:submit"), undefined, "Shift+Enter is a new line");
    await o.p.keyboard.press("Enter");
    assert.deepEqual(await o.last("morse:submit"), { text: "Add synced lyrics to songs that don’t have any" });
    // The window follows the card's height.
    const size = await o.last("morse:size");
    assert.ok(size && size.height > 100 && size.height <= 640, JSON.stringify(size));
    await o.p.keyboard.press("Escape");
    assert.ok((await o.sent()).some(([c]) => c === "morse:close"), "Esc closes");
  });
});

test("overlay: working, a question, a permission, the live change, an error, and stop", async (t) => {
  await withPage(t, "overlay", async (o) => {
    await open(o);
    await o.p.keyboard.type("Let me schedule messages to send later");
    await o.p.keyboard.press("Enter");
    await o.event({ type: "tool", name: "dossier", label: "Reading how Slack sends a message" });
    await o.event({ type: "tool", name: "backend_deploy_feature", label: "Writing the scheduler" });
    const steps = o.p.getByRole("list", { name: "Steps" });
    await steps.waitFor();
    assert.match((await steps.locator("[aria-current=step]").textContent()).replace(/\s+/g, " "), /^Now: Building the server part/);
    assert.match(await o.text(), /Writing the scheduler/);
    await o.p.getByRole("button", { name: "Stop" }).click();
    assert.ok((await o.sent()).some(([c]) => c === "morse:cancel"));

    await o.event({ type: "question", id: "q1", question: "Which time zone?", choices: ["Mine", "The recipient’s"] });
    const first = o.p.getByRole("button", { name: "Mine" });
    await first.waitFor();
    assert.ok(await first.evaluate((el) => el === document.activeElement), "the first answer has the focus");
    await o.p.keyboard.press("Tab");
    await o.p.keyboard.press("Enter");
    assert.deepEqual(await o.last("morse:answer"), { id: "q1", answer: "The recipient’s" });

    await o.event({ type: "question", id: "q2", question: "What should it be called?" });
    await o.p.getByRole("textbox", { name: "Your answer" }).fill("Send later");
    await o.p.keyboard.press("Enter");
    assert.deepEqual(await o.last("morse:answer"), { id: "q2", answer: "Send later" });

    await o.event({ type: "permission", id: "p1", permission: { kind: "feature", feature: "Scheduled messages", storage: true, hosts: ["slack.com"], secrets: ["Slack token"] } });
    await o.p.getByText("Allow Scheduled messages?").waitFor();
    assert.match(await o.text(), /Connect to slack\.com/);
    assert.doesNotMatch(await o.text(), JARGON);
    const allow = o.p.getByRole("button", { name: /^Allow/ });
    assert.ok(await allow.isDisabled(), "Allow waits for the key");
    await o.p.getByLabel("Slack token").fill("xoxb-1");
    await allow.click();
    assert.deepEqual(await o.last("morse:answer"), { id: "p1", grant: true, secrets: { "Slack token": "xoxb-1" } });
    await o.event({ type: "permission", id: "p2", permission: { kind: "relaunch", again: true } });
    // Seen for real: the agent's parallel tool calls replaced the prompt with
    // the working screen, so the person never saw it. The prompt stays.
    await o.event({ type: "tool", name: "Read", label: "Reading the feature's files" });
    await o.event({ type: "progress", line: "Still looking" });
    await o.p.getByText("Restart Spotify?").waitFor();
    assert.match(await o.text(), /restarts it this way each time you open it/);
    await o.p.getByRole("button", { name: "Not now" }).click();
    assert.deepEqual(await o.last("morse:answer"), { id: "p2", grant: false });

    // done with a mod is the new feature to try: Keep / Change / Undo.
    await o.event({ type: "done", summary: "Ready", mod: { title: "Scheduled messages", parts: [{ kind: "web" }, { kind: "backend", feature: "scheduled" }] } });
    const keep = o.p.getByRole("button", { name: /^Keep/ });
    await keep.waitFor();
    assert.ok(await keep.evaluate((el) => el === document.activeElement), "Keep has the focus: Enter keeps");
    assert.equal(await o.p.getByRole("list", { name: "What Morse added" }).locator("li").count(), 2);
    await o.p.getByRole("button", { name: "Change" }).click();
    await o.p.getByRole("textbox", { name: "What should change in Scheduled messages?" }).waitFor();
    await o.event({ type: "preview", mod: { title: "Scheduled messages" } });
    await o.p.getByRole("button", { name: "Undo" }).click();
    assert.ok((await o.sent()).some(([c]) => c === "morse:undo"));
    await o.event({ type: "reverted" });
    await o.p.getByText("Undone.", { exact: true }).waitFor();
    await o.event({ type: "preview", mod: { title: "Scheduled messages" } });
    await o.p.waitForFunction(() => /^Keep/.test((document.activeElement?.textContent || "").trim()));
    await o.p.keyboard.press("Enter");
    assert.ok((await o.sent()).some(([c]) => c === "morse:keep"));
    await o.event({ type: "kept", mod: {} });
    await o.p.locator("[role=dialog]").waitFor({ state: "detached", timeout: 3000 }); // kept: the overlay goes

    await open(o);
    await o.event({ type: "error", message: "Couldn’t find where Slack sends a message", hint: "Open a conversation, then try again." });
    const alert = o.p.getByRole("alert");
    await alert.waitFor();
    assert.match(await alert.innerText(), /Couldn’t find where Slack sends a message/);
    await o.p.getByRole("button", { name: "Try again" }).click();
    await o.p.getByRole("textbox", { name: "What do you want in Spotify?" }).waitFor();
  });
});

test("overlay: offline, and this app's mods", async (t) => {
  await withPage(t, "overlay", async (o) => {
    await open(o, { sessionId: null });
    assert.match(await o.text(), /Morse is starting/);
    assert.ok(await o.p.getByRole("textbox").isDisabled());

    await open(o);
    await o.emit("morse:mods", { mods: [{ id: "m1", title: "Synced lyrics", request: "Add synced lyrics", active: true, parts: [{ kind: "backend" }] }] });
    await o.p.getByRole("button", { name: "Features in Spotify" }).click();
    await o.p.getByText("Server", { exact: true }).waitFor();
    assert.doesNotMatch(await o.text(), JARGON);
    await o.p.getByRole("switch", { name: /Synced lyrics/ }).click();
    assert.deepEqual(await o.last("morse:mod"), { action: "toggle", id: "m1" });
    await o.p.getByRole("button", { name: "More for Synced lyrics" }).click();
    await o.p.getByRole("menuitem", { name: "Remove" }).click();
    await o.p.getByRole("alertdialog").waitFor();
    assert.equal((await o.last("morse:size")).height, 640, "the window takes its full height for the dialog");
    await o.p.getByRole("button", { name: "Remove" }).click();
    assert.deepEqual(await o.last("morse:mod"), { action: "remove", id: "m1" });
    await o.emit("morse:mods", { mods: [] });
    await o.p.getByText("No features in Spotify yet").waitFor();
  });
});

const SETTINGS = { effectiveHotkey: "Ctrl+Shift+Space", model: "auto", backendMode: "auto", transcription: "auto", startAtLogin: false, loginSet: true, reduceMotion: false };

test("the Morse window: first run, the Morse Backend and its features, settings", async (t) => {
  await withPage(t, "settings", async (o) => {
    assert.ok((await o.sent()).some(([c]) => c === "settings:ready"));
    await o.emit("settings:state", { ...SETTINGS, loginSet: false });
    await o.p.getByText("Morse is ready").waitFor();
    await o.p.getByRole("switch", { name: "Start Morse when you sign in" }).click();
    assert.deepEqual(await o.last("settings:set"), { startAtLogin: true });
    await o.p.keyboard.press("Tab");
    await o.p.getByRole("button", { name: /^Done/ }).click();
    assert.deepEqual(await o.last("settings:set"), { loginSet: true });

    // The Backend page asks the shell, and draws what comes back.
    await o.p.getByRole("radio", { name: "Features" }).waitFor();
    assert.deepEqual(await o.last("tray:action"), { action: "backend.status" });
    await o.emit("morse:state", { backend: { running: true, mode: "docker" }, features: [
      { id: "lyrics", title: "Synced lyrics", app: "Spotify", state: "running", permissions: { hosts: [], secrets: [] } },
      { id: "scheduled", title: "Scheduled messages", app: "Slack", state: "disabled", permissions: { hosts: ["slack.com"], secrets: ["SLACK_TOKEN"] } },
    ] });
    await o.p.getByText("Crashed").waitFor();
    assert.match(await o.text(), /slack\.com/);
    assert.doesNotMatch(await o.text(), JARGON);
    assert.equal(await o.p.getByRole("switch", { name: /Synced lyrics/ }).count(), 0, "no per-feature switch: the backend has none");
    await o.p.getByRole("button", { name: "Stop" }).click();
    assert.deepEqual(await o.last("tray:action"), { action: "backend.stop" });
    await o.p.getByRole("button", { name: "More for Scheduled messages" }).click();
    await o.p.getByRole("menuitem", { name: "Remove" }).click();
    await o.p.getByRole("alertdialog", { name: "Remove Scheduled messages?" }).waitFor();
    await o.p.getByRole("button", { name: "Remove" }).click();
    assert.deepEqual(await o.last("tray:action"), { action: "feature.remove", id: "scheduled" });
    await o.emit("morse:state", { backend: { running: true }, features: [] });
    await o.p.getByText("No features yet").waitFor();

    // Settings: a choice saves, and says so.
    await o.p.getByRole("radio", { name: "Settings" }).click();
    await o.p.getByRole("switch", { name: "Reduce motion" }).click();
    assert.deepEqual(await o.last("settings:set"), { reduceMotion: true });
    await o.p.getByText("Saved").waitFor();
    assert.equal(await o.p.evaluate(() => document.documentElement.dataset.motion), "reduce", "the motion setting applies at once");
    // Morse's models are the only builder, and the overlay's menu the only model choice.
    assert.doesNotMatch(await o.text(), /Built by|Claude|Codex|API key/);
    assert.equal(await o.p.getByRole("combobox", { name: "Model" }).count(), 0, "no model choice in Settings");
    // Usage and crash reports: on unless the setting says false; one switch turns them off.
    const sharing = o.p.getByRole("switch", { name: "Share usage and crash reports" });
    assert.equal(await sharing.getAttribute("aria-checked"), "true", "on by default");
    await sharing.click();
    assert.deepEqual(await o.last("settings:set"), { telemetry: false });
  });
});

test("the Morse window says so when the shell doesn't answer about the features", async (t) => {
  await withPage(t, "settings", async (o) => {
    await o.emit("settings:state", SETTINGS);
    await o.p.getByText("Couldn’t load your features").waitFor({ timeout: 8000 });
    await o.p.getByRole("button", { name: "Try again" }).click();
    assert.equal((await o.sent()).filter(([c, p]) => c === "tray:action" && p.action === "backend.status").length, 2);
  });
});

const OFFERS = { plans: [{ key: "starter", name: "Starter", usd: 10, credits: 1000 }, { key: "pro", name: "Pro", usd: 30, credits: 3000 }], packs: [{ key: "pack-1000", name: "1,000 credits", usd: 10, credits: 1000 }], creditUsd: 0.01 };

test("the Morse window's account: sign in with a code, then credits, packs, plans and sign out", async (t) => {
  await withPage(t, "settings", async (o) => {
    await o.emit("settings:state", SETTINGS);
    await o.p.getByRole("radio", { name: "Account" }).click();
    assert.deepEqual(await o.last("account:action"), { action: "status" });
    await o.emit("account:state", { account: { configured: true, signedIn: false, balance: 87.4 }, offers: OFFERS });
    await o.p.getByText("Credits on this computer").waitFor();
    assert.match(await o.text(), /87 credits/);
    assert.ok(await o.p.getByRole("button", { name: "Send code" }).isDisabled());
    await o.p.getByRole("textbox", { name: "Email" }).fill("ada@example.com");
    await o.p.keyboard.press("Enter");
    assert.deepEqual(await o.last("account:action"), { action: "sendCode", email: "ada@example.com" });
    await o.p.getByText("Code sent. Check your email.").waitFor();
    // A wrong code says so, in place.
    await o.p.evaluate(() => { const inv = window.morse.invoke; window.morse.invoke = (c, p) => (p?.action === "verify" ? (window.__sent.push([c, p]), Promise.resolve({ error: "That code didn’t work. Check it, or send a new one." })) : inv(c, p)); });
    await o.p.getByRole("textbox", { name: "Code" }).fill("123456");
    await o.p.getByRole("button", { name: "Sign in" }).click();
    assert.deepEqual(await o.last("account:action"), { action: "verify", email: "ada@example.com", code: "123456" });
    await o.p.getByText("That code didn’t work.", { exact: false }).waitFor();

    await o.emit("account:state", { account: { configured: true, signedIn: true, email: "ada@example.com", balance: 46 }, offers: OFFERS });
    await o.p.getByText("46 credits left").waitFor();
    await o.p.getByRole("button", { name: "Buy credits" }).click();
    await o.p.getByRole("menuitem", { name: /1,000 credits/ }).click();
    assert.deepEqual(await o.last("account:action"), { action: "checkout", kind: "pack", key: "pack-1000" });
    await o.p.getByText("Finish in your browser.").waitFor();
    await o.p.getByRole("button", { name: "Choose a plan" }).click();
    await o.p.getByRole("menuitem", { name: /Pro/ }).click();
    assert.deepEqual(await o.last("account:action"), { action: "checkout", kind: "plan", key: "pro" });

    await o.emit("account:state", { account: { configured: true, signedIn: true, email: "ada@example.com", plan: "pro", planName: "Pro", renews: "2026-12-27T12:00:00Z", balance: 3046 }, offers: OFFERS });
    await o.p.getByText("Pro plan").waitFor();
    assert.match(await o.text(), /3,000 credits a month, \$30\. Renews Dec 27\./);
    await o.p.getByRole("button", { name: "Manage plan" }).click();
    assert.deepEqual(await o.last("account:action"), { action: "portal" });
    await o.p.getByRole("button", { name: "Sign out" }).click();
    assert.deepEqual(await o.last("account:action"), { action: "signOut" });
    assert.doesNotMatch(await o.text(), JARGON);

    // Not set up: says so, and keeps showing this computer's credits.
    await o.emit("account:state", { account: { configured: false, signedIn: false, balance: 12 }, offers: OFFERS });
    await o.p.getByText("Accounts aren’t set up", { exact: false }).waitFor();
    // The shell can send the window to a page (the overlay's "Add credits").
    await o.p.getByRole("radio", { name: "Settings" }).click();
    await o.emit("settings:page", { page: "account" });
    // The page asks once it has switched, which can be a moment after the event.
    await o.p.waitForFunction(() => window.__sent.filter(([c]) => c === "account:action").at(-1)?.[1]?.action === "status", null, { timeout: 5000 }).catch(() => {});
    assert.deepEqual(await o.last("account:action"), { action: "status" }, "the page asks again when it opens");
    await o.emit("account:state", { account: { configured: true, signedIn: false, balance: 12 }, offers: OFFERS });
    await o.p.getByText("Credits on this computer").waitFor();
  });
});

test("overlay: the model menu is the only model choice: Morse's models only, and a pick saves the model", async (t) => {
  await withPage(t, "overlay", async (o) => {
    const m = (id, label, tier, available = true) => ({ id, provider: "openai", providerName: "OpenAI", label, tier, note: "", available, credits: { input: 5, output: 25 } });
    const catalog = { models: [m("gpt-6.2-sol", "GPT-6.2 Sol", "top"), m("gpt-6-luna", "GPT-6 Luna", "fast"), { ...m("glm-5.3", "GLM 5.3", "top", false), provider: "zai" }], defaultModel: "gpt-6.2-sol" };
    await open(o, { settings: { effectiveHotkey: "Ctrl+Shift+Space", model: "auto", catalog, credits: { balance: 87 } } });
    const trigger = o.p.getByRole("button", { name: "Model" });
    assert.match(await trigger.innerText(), /GPT-6\.2 Sol/, "automatic shows the default model");
    await trigger.click();
    // The menu opens a moment after the click; allInnerTexts doesn't wait for it.
    await o.p.getByRole("menuitemradio").first().waitFor();
    const items = await o.p.getByRole("menuitemradio").allInnerTexts();
    assert.equal(items.length, 3);
    assert.ok(!items.some((x) => /Claude|Codex|agent/i.test(x)), items.join(" | "));
    await o.p.getByRole("menuitemradio", { name: /GPT-6 Luna/ }).click();
    assert.deepEqual(await o.last("settings:set"), { model: "gpt-6-luna" });
  });
});

test("overlay: low on credits, the credits label becomes Add credits, which opens the account page", async (t) => {
  await withPage(t, "overlay", async (o) => {
    const catalog = { models: [{ id: "gpt-6.2-sol", provider: "openai", providerName: "OpenAI", label: "GPT-6.2 Sol", tier: "top", note: "", available: true, credits: { input: 5, output: 25 } }], defaultModel: "gpt-6.2-sol" };
    const settings = (balance) => ({ effectiveHotkey: "Ctrl+Shift+Space", model: "gpt-6.2-sol", catalog, credits: { balance } });
    await open(o, { settings: settings(87) });
    await o.p.getByText("87 credits").waitFor();
    assert.equal(await o.p.getByRole("button", { name: /Add credits/ }).count(), 0);
    await open(o, { settings: settings(4.2) });
    await o.p.getByRole("button", { name: /Add credits/ }).click();
    assert.deepEqual(await o.last("morse:settings"), { page: "account" });
    await open(o, { settings: settings(-0.4) });
    await o.p.getByRole("button", { name: "Out of credits. Add credits" }).waitFor();
  });
});

test("the Morse window: Morse's version and its update, Restart to update, Check now", async (t) => {
  await withPage(t, "settings", async (o) => {
    await o.emit("settings:state", SETTINGS);
    await o.emit("update:state", { version: "2.0.0", state: "checking", next: null, percent: null, restartPending: false });
    await o.p.getByRole("radio", { name: "Settings" }).click();
    await o.p.getByText("Morse 2.0.0").waitFor();
    await o.p.getByText("Checking…").waitFor();
    await o.emit("update:state", { version: "2.0.0", state: "up-to-date", next: null, percent: null, restartPending: false });
    await o.p.getByText("Up to date").waitFor();
    await o.p.getByRole("button", { name: "Check now" }).click();
    assert.ok((await o.sent()).some(([c]) => c === "update:check"));
    await o.emit("update:state", { version: "2.0.0", state: "downloading", next: "2.0.1", percent: 40, restartPending: false });
    await o.p.getByText("Downloading Morse 2.0.1…").waitFor();
    await o.emit("update:state", { version: "2.0.0", state: "ready", next: "2.0.1", percent: null, restartPending: false });
    await o.p.getByText("Update ready").waitFor();
    await o.p.getByRole("button", { name: "Restart to update" }).click();
    assert.ok((await o.sent()).some(([c]) => c === "update:restart"));
    await o.emit("update:state", { version: "2.0.0", state: "ready", next: "2.0.1", percent: null, restartPending: true });
    await o.p.getByText("Waiting to restart…").waitFor();
    assert.equal(await o.p.getByRole("button", { name: "Restart to update" }).count(), 0);
    const text = await o.text();
    assert.doesNotMatch(text, /!|error|failed/i, "calm words, no errors");
  });
});

test("parts: draws a mod's overlay parts at their rects, reports clicks and where it drew", async (t) => {
  await withPage(t, "parts", async (o) => {
    assert.ok((await o.sent()).some(([c]) => c === "parts:ready"));
    await o.emit("morse:parts", { parts: [
      { id: "p1", rect: { x: 20, y: 400, width: 240, height: 56 }, overlay: { title: "Morse", elements: [
        { type: "button", key: "new-tab", label: "New tab", icon: "plus" }] } },
      { id: "p2", rect: { x: 400, y: 40, width: 260, height: 150 }, overlay: { elements: [
        { type: "panel", key: "e0", title: "Tabs", elements: [{ type: "text", key: "e0.0", text: "Open a tab from here." },
          { type: "toggle", key: "e0.1", label: "Keep it open" }] }] } },
      { id: "broken", rect: null, overlay: { elements: [] } },
    ] });
    const button = o.p.getByRole("button", { name: "New tab" });
    await button.waitFor();
    await o.p.waitForTimeout(800); // the bar rises in (motion)
    const box = await button.boundingBox();
    assert.ok(box.x >= 20 && box.x + box.width <= 260 && box.y >= 400 && box.y + box.height <= 456, JSON.stringify(box));
    assert.match(await o.text(), /Tabs/);
    assert.match(await o.text(), /Open a tab from here/);
    // Where it drew: one rect per part, inside each part's room.
    const shape = await o.last("parts:shape");
    assert.equal(shape.rects.length, 2, JSON.stringify(shape));
    assert.ok(shape.rects.every((r) => r.width > 0 && r.height > 0));
    await button.click();
    assert.deepEqual(await o.last("parts:click"), { id: "p1", key: "new-tab" });
    assert.ok(await button.isDisabled(), "busy while the app does it");
    await o.emit("parts:result", { id: "p1", key: "new-tab", ok: false, error: "No element matching New Tab" });
    await o.p.getByText("No element matching New Tab").waitFor();
    assert.ok(!(await button.isDisabled()), "ready again after the result");
    await o.p.getByRole("switch").click();
    assert.deepEqual(await o.last("parts:click"), { id: "p2", key: "e0.1" });
    await o.emit("morse:parts", { parts: [] });
    // Parts leave with the kit's exit motion, so wait for them to go.
    await o.p.getByRole("button").first().waitFor({ state: "detached", timeout: 5000 }).catch(() => {});
    assert.equal(await o.p.getByRole("button").count(), 0, "removed when the shell says so");
  });
});

// The first shortcut press after Morse starts was ~5x slower than later ones
// (47 vs 9 ms to a painted bar): the bar's code ran for the first time, and
// styles, layout and fonts were worked out for the first time. The overlay now
// draws the bar once, hidden, while it waits. Timed against later opens in the
// same page, so a slow machine slows both.
test("overlay: the first open after loading is about as quick as later ones, and the warm-up leaves nothing behind", async (t) => {
  const ratios = [], times = [];
  for (let run = 0; run < 3; run++) {
    await withPage(t, "overlay", async (o) => {
      // The warm-up starts a second after load, at an idle moment: wait for it
      // to come and go (a fixed wait missed it on a busy Windows runner).
      await o.p.evaluate(() => new Promise((resolve, reject) => {
        let came = false;
        const look = () => { if (document.querySelector("body > [inert]")) came = true; else if (came) { mo.disconnect(); resolve(); } };
        const mo = new MutationObserver(look);
        mo.observe(document.body, { childList: true });
        look();
        setTimeout(() => reject(new Error("the warm-up didn't run within 10 s")), 10_000);
      }));
      assert.equal(await o.p.locator("body > [inert]").count(), 0, "the hidden bar is gone");
      assert.deepEqual((await o.sent()).map(([c]) => c), ["morse:ready"], "the warm-up sends nothing to the shell");
      const openOnce = () => o.p.evaluate(async () => {
        const t0 = performance.now();
        window.__emit("morse:open", { target: { name: "Slack" }, capabilities: {}, settings: { catalog: { models: [{ id: "a", provider: "openai", label: "GPT", tier: "top", available: true, credits: null }], defaultModel: "a" }, credits: { balance: 50 } }, sessionId: "s" });
        window.__emit("morse:mods", { mods: [{ id: "m1", title: "Dark mode" }] });
        // Until the bar is in the page and laid out. Waiting for frames instead
        // measured mostly where the open fell in the 16 ms frame cycle.
        await new Promise((r) => {
          const done = () => { const d = document.querySelector("[role=dialog]"); if (d) { d.getBoundingClientRect(); mo.disconnect(); r(); } };
          const mo = new MutationObserver(done);
          mo.observe(document.body, { childList: true, subtree: true });
          done();
        });
        const ms = performance.now() - t0;
        window.__emit("morse:hide");
        await new Promise((r) => setTimeout(r, 150));
        return ms;
      });
      const first = await openOnce();
      const later = [];
      for (let i = 0; i < 5; i++) later.push(await openOnce());
      const mid = later.sort((a, b) => a - b)[2];
      ratios.push(first / mid);
      times.push(`${first.toFixed(0)}/${mid.toFixed(0)} ms`);
    });
    if (!ratios.length) return;   // skipped: no Chromium
  }
  // Each run in a fresh browser; the middle one of three. Without the warm-up:
  // about 39 ms against 5 ms (8x).
  t.diagnostic(`first/later open: ${times.join(", ")}`);
  const ratio = ratios.sort((a, b) => a - b)[1];
  assert.ok(ratio <= 2, `the first open took ${ratio.toFixed(2)}x as long as later ones (runs: ${ratios.map((r) => r.toFixed(2)).join(", ")}; first/later: ${times.join(", ")})`);
});
