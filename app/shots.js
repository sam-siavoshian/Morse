// Screenshot harness. Runs the real shell pieces (shell.js: the overlay
// window; the host: the pages, their CSP and the window.morse bridge,
// app/host/inject.js) with the built renderer in app/ui, drives every state of
// the overlay and every page of the Morse window through the same IPC channels
// main.js uses, and writes each in light and dark into docs/screenshots/v2/.
// It talks to the host through app/host/electron.js, like main.js, and reads
// pages with the host's harness-only win.eval, win.capture and win.input.
//
// The overlay is captured over a real app window: Excalidraw (excalidraw.com,
// open source) in a host window, so this needs the network. The overlay
// window is transparent; its capture keeps the alpha, and the two are layered
// exactly as the desktop does it. Captures are at the display's scale: run it
// on a 2x display, as the shots in the repository are.
//
//   cd app && bun run build:ui
//   MORSE_SHOTS=1 MORSE_SHELL=app/shots.js <the host's development build>
//   MORSE_SHOTS_ONLY=overlay-preview ...                (only the names that contain it)

import { app, BrowserWindow, ipcMain, nativeTheme } from "./host/electron.js";
import path from "node:path";
import { promises as fs } from "node:fs";
import { fileURLToPath } from "node:url";
import { createOverlayWindow, overlayBoundsFor, miniBounds, MINI_SIZE, OVERLAY_SIZE, SETTINGS_URL, PARTS_URL } from "./shell.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(HERE, "..", "docs", "screenshots", "v2");
const APP_URL = process.env.MORSE_SHOTS_APP || "https://excalidraw.com/";
const W = 1200, H = 760;              // the target app's window, in CSS pixels
const SW = 720, SH = 600;             // the Morse window (main.js opens it at this size)
const ONLY = process.env.MORSE_SHOTS_ONLY || "";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const written = [];

// ---------------------------------------------------------------- sample data
// Morse's models, exactly as the service lists them.
const { modelList, DEFAULT_MODEL, MARGIN, CREDIT_USD } = await import("../src/agent/models.js");
const CATALOG = { models: modelList(), defaultModel: DEFAULT_MODEL, margin: MARGIN, creditUsd: CREDIT_USD };
const MODEL_SETTINGS_ = () => ({ ...SETTINGS, model: "gpt-6.2-sol", catalog: CATALOG, credits: { balance: 874, spent: 126 } });
// The Morse account, as account.status and billing.plans send it.
const { catalog: planCatalog } = await import("../src/billing/plans.js");
const OFFERS = planCatalog();
const SIGNED_OUT = { account: { configured: true, signedIn: false, balance: 87.4, source: "local" }, offers: OFFERS };
const SIGNED_IN = { account: { configured: true, signedIn: true, email: "ada@example.com", plan: "pro", planName: "Pro", status: "active", renews: "2026-12-27T00:00:00Z", balance: 2412.5, source: "account" }, offers: OFFERS };
const SIGNED_IN_NO_PLAN = { account: { ...SIGNED_IN.account, plan: null, planName: null, renews: null, balance: 46 }, offers: OFFERS };
// Every example is a full feature: a part in the app, a part on the Morse
// Backend, and storage. Nothing here is theming.

const HOTKEY = "Ctrl+Shift+Space";
const TARGET = { name: "Excalidraw", kind: "browser" }; // .icon: the app's own icon, read from the page below as main.js reads it from the app
const CAPS = { web: { ok: true }, native: { ok: false }, ui: { ok: true } };
const SETTINGS = { effectiveHotkey: HOTKEY, hotkey: "", model: "auto", backendMode: "auto", transcription: "auto", startAtLogin: true, loginSet: true };
const MODEL_SETTINGS = MODEL_SETTINGS_();
const REQUEST = "Keep every board I draw and let me search old ones by what’s written on them";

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

// Your features in each app, for the Morse window (mods.list): the first three use the server features above.
const ALL_MODS = [
  { id: "m-boards", title: "Board archive", active: true, match: { name: "Excalidraw" }, find: { say: "The Boards button, top left." }, parts: [{ kind: "backend", feature: "board-archive" }] },
  { id: "m-lyrics", title: "Synced lyrics", active: true, match: { name: "Spotify" }, find: { say: "Under the album art." }, parts: [{ kind: "backend", feature: "lyrics" }] },
  { id: "m-scheduled", title: "Scheduled messages", active: true, match: { name: "Slack" }, find: { say: "The clock beside Send." }, parts: [{ kind: "backend", feature: "scheduled" }] },
  { id: "m-sidebar", title: "Quieter sidebar", active: false, match: { name: "Slack" }, parts: [{ kind: "web" }] },
];

const ev = (event) => ({ event });
// Morse's own steps for this request (its plan tool), as it moves through them.
const step = (titles, now) => ({ type: "plan", steps: titles.map((title, i) => ({ title, state: i < now ? "done" : i === now ? "now" : "next" })) });
const BOARD_STEPS = ["Find how Excalidraw saves a board", "Keep every board on this computer", "Add a Boards button to the toolbar", "Check it on screen"];
const WORKING = [
  { type: "progress", line: "Thinking" },
  step(BOARD_STEPS, 0),
  { type: "tool", name: "dossier", label: "Reading how Excalidraw saves a board" },
  step(BOARD_STEPS, 1),
  { type: "tool", name: "backend_deploy_feature", label: "Building the board archive server" },
  { type: "progress", line: "Making room for your boards" },
];
const PREVIEW = {
  type: "preview",
  summary: "Every board saves as you draw. Find old ones by their words.",
  mod: { title: "Board archive", parts: [
    { kind: "web", title: "In Excalidraw", summary: "A Boards button on the toolbar." },
    { kind: "backend", feature: "board-archive", title: "Server", summary: "Saves each board and searches its words." },
    { kind: "backend", storage: true, title: "Saved data", summary: "Your boards, on this computer." },
  ] },
};

const READY = { ...PREVIEW, type: "done" };

// ---------------------------------------------------------------- the states

const OVERLAY = [
  ["overlay-bar", "The overlay over Excalidraw: say the feature you want", async (o) => { await open(o); }],
  ["overlay-models", "Morse's models: the model menu at the foot of the composer, and the credits left", async (o) => { await open(o, { settings: MODEL_SETTINGS }); }],
  ["overlay-models-open", "The model menu open: top and fast models with their maker's mark (Z.ai's, GLM's maker, for Abliteration)", async (o) => { await open(o, { settings: MODEL_SETTINGS }); await openSelect(o.win, "Model"); }],
  ["overlay-models-abliteration", "GLM 5.3 (abliterated) chosen: the Z.ai mark on the menu, the credits left", async (o) => { await open(o, { settings: { ...MODEL_SETTINGS, model: "abliterated-model-large-v2" } }); }],
  ["overlay-bar-typed", "A request typed with the keyboard, ready to send", async (o) => { await open(o); await type(o.win, REQUEST); }],
  ["overlay-working", "Building it: the step it's on, across the app, the server and storage", async (o) => { await open(o); await type(o.win, REQUEST); await key(o.win, "Return"); await events(o, WORKING); await sleep(1200); }],
  ["overlay-question", "Morse asks a question with choices", async (o) => { await open(o); await events(o, [...WORKING.slice(0, 2), { type: "question", id: "q1", question: "Save a board on every change, or when you close it?", choices: ["Every change", "When I close it"] }]); }],
  ["overlay-question-text", "Morse asks a question you answer in words", async (o) => { await open(o); await events(o, [...WORKING.slice(0, 2), { type: "question", id: "q2", question: "What should search look at besides the text on a board?" }]); }],
  ["overlay-permission-feature", "A feature asks for what it needs: saved data, a site, a key", async (o) => { await open(o); await events(o, [...WORKING, { type: "permission", id: "p1", permission: { kind: "feature", feature: "Board archive", storage: "Up to 500 MB for your boards.", hosts: ["api.openai.com"], secrets: ["OpenAI API key"] } }]); }],
  ["overlay-permission-command", "Morse asks before it runs a command: the exact command, where, and what it sets", async (o) => { await open(o); await events(o, [...WORKING.slice(0, 2), { type: "permission", id: "h1", permission: { kind: "host", action: "run", command: "ffmpeg -i board.mp4 -vf scale=1280:-2 board-small.mp4", cwd: "~/Movies", env: ["NO_COLOR=1"] } }]); }],
  ["overlay-permission-file", "Morse asks before it changes a file outside its own folder", async (o) => { await open(o); await events(o, [...WORKING.slice(0, 2), { type: "permission", id: "h2", permission: { kind: "host", action: "write", path: "~/Documents/boards/index.md" } }]); }],
  ["overlay-permission-terminal", "Morse asks before a feature types into your open terminal", async (o) => { await open(o); await events(o, [...WORKING.slice(0, 2), { type: "permission", id: "h3", permission: { kind: "host", action: "run", command: "npm test", cwd: "your open iterm2 terminal" } }]); }],
  ["overlay-permission-clipboard", "Morse asks before it reads what you copied", async (o) => { await open(o); await events(o, [...WORKING.slice(0, 2), { type: "permission", id: "h4", permission: { kind: "host", action: "clipboard", path: "What you copied" } }]); }],
  ["overlay-permission-window", "Morse asks before it reads another app's window", async (o) => { await open(o); await events(o, [...WORKING.slice(0, 2), { type: "permission", id: "h5", permission: { kind: "host", action: "window", path: "Mail: Inbox" } }]); }],
  ["overlay-permission-also", "Morse asks before a feature changes a second app", async (o) => { await open(o); await events(o, [...WORKING.slice(0, 2), { type: "permission", id: "h6", permission: { kind: "also", app: "Notion" } }]); }],
  ["overlay-permission-system", "Morse asks before a feature runs outside the app", async (o) => { await open(o); await events(o, [...WORKING.slice(0, 2), { type: "permission", id: "h7", permission: { kind: "also", system: true, app: "Excalidraw" } }]); }],
  ["overlay-permission-local", "A feature that runs a program and uses a folder says so first", async (o) => { await open(o); await events(o, [...WORKING, { type: "permission", id: "p3", permission: { kind: "feature", feature: "Video export", commands: ["ffmpeg"], paths: ["~/Movies"], packages: true } }]); }],
  ["overlay-permission-saved-key", "A feature asks for a key you saved: no field for it, only for the one you haven't", async (o) => { await open(o); await events(o, [...WORKING, { type: "permission", id: "p3", permission: { kind: "feature", feature: "Read aloud", hosts: ["api.elevenlabs.io"], secrets: ["elevenlabs_api_key", "deepl_key"], saved: ["elevenlabs_api_key"], labels: { elevenlabs_api_key: "ElevenLabs key", deepl_key: "DeepL key" } } }]); }],
  ["overlay-permission-reopen", "Morse asks to reopen the app once", async (o) => { await open(o); await events(o, [WORKING[0], { type: "permission", id: "p2", permission: { kind: "relaunch" } }]); }],
  ["overlay-preview", "The new feature to try: Keep, Change, Undo, and its parts", async (o) => { await open(o); await events(o, [...WORKING, PREVIEW, READY]); }],
  ["overlay-preview-checking", "The new feature is in the app and Morse still checks it: it says so, and what it is doing", async (o) => { await open(o); await type(o.win, REQUEST); await key(o.win, "Return"); await events(o, [...WORKING, PREVIEW, { type: "tool", name: "screenshot", label: "Looking at Excalidraw" }]); await sleep(1200); }],
  ["overlay-preview-unseen", "The new feature can't be seen yet: Morse hasn't found the app's window", async (o) => { await open(o); await events(o, [...WORKING, PREVIEW, { ...READY, unseen: "window" }]); }],
  ["overlay-change", "Change: the next request refines the new feature", async (o) => { await open(o); await events(o, [...WORKING, PREVIEW, READY]); await click(o.win, "Change"); }],
  ["overlay-error", "It didn't work: what went wrong and Try again", async (o) => { await open(o); await events(o, [...WORKING.slice(0, 3), { type: "error", message: "Couldn’t wire the archive into Excalidraw", hint: "Excalidraw changed how it saves while Morse worked. Try again.", details: "web_eval: TypeError: Cannot read properties of undefined (reading 'getSceneElements')\n    at board-archive/client.js:41:18" }]); }],
  ["overlay-offline", "Morse's service isn't answering yet", async (o) => { await open(o, { sessionId: null }); }],
  ["overlay-done", "Finished with nothing to keep: a quiet word in the bar", async (o) => { await open(o); await type(o.win, "Tell me which of my boards I haven’t opened this year"); await key(o.win, "Return"); await events(o, [WORKING[0], WORKING[1], { type: "done", summary: "Done. 4 boards haven’t been opened this year: they’re listed in Excalidraw’s Open dialog" }]); }],
  ["overlay-undone", "After Undo: the app is as it was", async (o) => { await open(o); await events(o, [...WORKING, PREVIEW]); await click(o.win, "Undo"); o.win.webContents.send("session.event", ev({ type: "reverted" })); await sleep(500); }],
  ["overlay-mods", "Features in this app: on or off, share, remove", async (o) => { await open(o, { mods: MODS }); await click(o.win, "Features in Excalidraw"); }],
  ["overlay-mods-remove", "Removing a mod asks first", async (o) => { await open(o, { mods: MODS }); await click(o.win, "Features in Excalidraw"); await click(o.win, "More for Board archive"); await sleep(300); await click(o.win, "Remove", "[role=menuitem]"); }],
  ["overlay-minimized", "Minimized while Morse builds: a small bar in the corner, what it is doing and for how long", async (o) => { await open(o); await type(o.win, REQUEST); await key(o.win, "Return"); await events(o, WORKING); await click(o.win, "Minimize"); await sleep(600); }],
  ["overlay-minimized-needs-you", "Minimized, and Morse has a question: the small bar says it needs you", async (o) => { await open(o); await events(o, WORKING.slice(0, 2)); await click(o.win, "Minimize"); await events(o, [{ type: "question", id: "q1", question: "Save a board on every change, or when you close it?", choices: ["Every change", "When I close it"] }]); }],
  ["overlay-minimized-ready", "Minimized, and the feature is ready: the small bar says so", async (o) => { await open(o); await events(o, WORKING.slice(0, 2)); await click(o.win, "Minimize"); await events(o, [PREVIEW, READY]); }],
  ["overlay-resumed", "Opened again over the app while Morse works: where it was, its clock still running", async (o) => { await open(o, { view: { request: REQUEST, startedAt: Date.now() - 95_000, events: [step(BOARD_STEPS, 2), WORKING.at(-1)] } }); await sleep(600); }],
  ["overlay-sessions", "Choose an app, with the sessions Morse has open: how each is going, open it or end it", async (o) => { sessionsNow = SESSIONS(); await open(o); await events(o, WORKING.slice(0, 2)); await click(o.win, "Excalidraw. Choose another app"); await sleep(600); sessionsNow = []; }],
  ["overlay-sessions-end", "Ending a session that needs you asks first", async (o) => { sessionsNow = SESSIONS(); await open(o); await click(o.win, "Excalidraw. Choose another app"); await sleep(600); await click(o.win, "End the session in Figma"); await sleep(400); sessionsNow = []; }],
  ["overlay-pick", "Morse opened from the dock or Start: choose the app to change", async (o) => { await open(o, { target: {}, sessionId: null, pick: true }); await sleep(400); }],
  ["overlay-pick-search", "Type to find the app; Enter works on it", async (o) => { await open(o, { target: {}, sessionId: null, pick: true }); await sleep(400); await type(o.win, "s"); }],
  ["overlay-switch", "Another app without opening Morse again: the app's name at the top", async (o) => { await open(o); await click(o.win, "Excalidraw. Choose another app"); await sleep(400); }],
  ["overlay-mods-empty", "No features in this app yet", async (o) => { await open(o, { mods: [] }); await click(o.win, "Features in Excalidraw"); }],
  ["overlay-add-credits", "Credits are low: the label at the composer's foot becomes Add credits", async (o) => { await open(o, { settings: { ...MODEL_SETTINGS, credits: { balance: 4.2, spent: 95.8 } } }); }],
  ["overlay-sign-in-for-credits", "Signed out of accounts that are set up: no balance, a way to sign in for the free credits", async (o) => { await open(o, { settings: { ...MODEL_SETTINGS, credits: { balance: 250, needsSignIn: true } } }); }],
  ["overlay-sign-in", "Sign in right in the overlay: from Sign in for free credits", async (o) => { await open(o, { settings: { ...MODEL_SETTINGS, credits: { balance: 250, needsSignIn: true } } }); await click(o.win, "Sign in for free credits"); await sleep(400); }],
  ["overlay-sign-in-code", "Sign in in the overlay: the code was sent", async (o) => { await open(o, { settings: { ...MODEL_SETTINGS, credits: { balance: 250, needsSignIn: true } } }); await click(o.win, "Sign in for free credits"); await sleep(400); await fill(o.win, "Email", "ada@example.com"); await click(o.win, "Send code"); }],
  ["overlay-signed-out", "A request that needs an account: Sign in, not Try again", async (o) => { await open(o, { settings: { ...MODEL_SETTINGS, credits: { balance: 250, needsSignIn: true } } }); await events(o, [WORKING[0], { type: "error", code: "signed_out", message: "Sign in to your Morse account to use Morse's models." }]); }],
  ["overlay-out-of-credits", "The run stopped for want of credits: Buy credits, not Try again", async (o) => { await open(o, { settings: { ...MODEL_SETTINGS, credits: { balance: 0 } } }); await events(o, [...WORKING.slice(0, 2), { type: "error", code: "out_of_credits", message: "You're out of credits. Add credits in Morse's settings to keep going." }]); }],
];

const WINDOW = [
  ["window-welcome", "First run, step 1: sign in with your email (or Not now)", async (w) => { accountNow = SIGNED_OUT; await settingsState(w, { ...SETTINGS, loginSet: false, startAtLogin: false }); await sleep(400); }],
  ["window-welcome-google", "First run with Google and GitHub switched on: their buttons first, then email", async (w) => { accountNow = { ...SIGNED_OUT, account: { ...SIGNED_OUT.account, providers: ["google", "github"] } }; await settingsState(w, { ...SETTINGS, loginSet: false, startAtLogin: false }); await sleep(400); }],
  ["window-welcome-code", "First run, step 1: the code was sent; the 6th digit signs in", async (w) => { accountNow = SIGNED_OUT; await settingsState(w, { ...SETTINGS, loginSet: false, startAtLogin: false }); await sleep(400); await fill(w, "Email", "ada@example.com"); await click(w, "Send code"); }],
  ["window-welcome-ready", "First run, step 2: how Morse works, start at login", async (w) => { accountNow = SIGNED_IN; await settingsState(w, { ...SETTINGS, loginSet: false, startAtLogin: false }); await sleep(400); }],
  ["window-backend", "Features: the server, your features by app, and one only on the server", async (w) => { await settingsState(w, SETTINGS); await backendState(w, { backend: { running: true, mode: "docker" }, features: FEATURES, mods: ALL_MODS }); }],
  ["window-backend-remove", "Removing a feature asks first", async (w) => { await settingsState(w, SETTINGS); await backendState(w, { backend: { running: true, mode: "docker" }, features: FEATURES, mods: ALL_MODS }); await click(w, "More for Scheduled messages"); await sleep(300); await click(w, "Remove", "[role=menuitem]"); }],
  ["window-backend-off", "The server is off: features that need it wait", async (w) => { await settingsState(w, SETTINGS); await backendState(w, { backend: { running: false }, features: [], mods: ALL_MODS.slice(0, 2) }); }],
  ["window-backend-empty", "No features yet", async (w) => { await settingsState(w, SETTINGS); await backendState(w, { backend: { running: true }, features: [], mods: [] }); }],
  ["window-backend-loading", "Loading your features", async (w) => { await settingsState(w, SETTINGS); }],
  ["window-backend-failed", "The shell didn't say: couldn't load, Try again", async (w) => { await settingsState(w, SETTINGS); await sleep(4300); }],
  ["window-keys", "Keys: the keys features use, by name and last four, locked with the Keychain", async (w) => { keysNow = { protection: "keychain", keys: SAVED_KEYS, providers: KEY_PROVIDERS }; await settingsState(w, SETTINGS); await click(w, "Keys", "[role=radio],[role=tab],button"); await sleep(500); }],
  ["window-keys-empty", "Keys: none yet, what keys are for", async (w) => { keysNow = { protection: "keychain", keys: [], providers: KEY_PROVIDERS }; await settingsState(w, SETTINGS); await click(w, "Keys", "[role=radio],[role=tab],button"); await sleep(500); }],
  ["window-keys-file", "Keys without a keychain: only file permissions protect them", async (w) => { keysNow = { protection: "file", keys: SAVED_KEYS.slice(0, 1), providers: KEY_PROVIDERS }; await settingsState(w, SETTINGS); await click(w, "Keys", "[role=radio],[role=tab],button"); await sleep(500); }],
  ["window-settings", "Settings: shortcut, apps, voice to text, sign in, reports, changes to Morse", async (w) => { await settingsState(w, SETTINGS); await click(w, "Settings", "[role=radio],[role=tab],button"); }],
  ["window-account-signed-out", "Account, signed out: an email for the sign-in code, and the free credits a new account starts with", async (w) => { await accountPage(w, SIGNED_OUT); }],
  ["window-account-code-sent", "Account: the code was sent; type it to sign in", async (w) => { await accountPage(w, SIGNED_OUT); await fill(w, "Email", "ada@example.com"); await click(w, "Send code"); }],
  ["window-account-signed-in", "Account, signed in: the plan, the credits left, Buy credits and Manage plan", async (w) => { await accountPage(w, SIGNED_IN); }],
  ["window-account-buy", "Account with no plan: Buy credits opens the packs", async (w) => { await accountPage(w, SIGNED_IN_NO_PLAN); await click(w, "Buy credits"); await sleep(400); }],
  ["window-settings-sharing", "Settings, at the foot: Share usage and crash reports, on by default", async (w) => {
    await settingsState(w, SETTINGS); await click(w, "Settings", "[role=radio],[role=tab],button");
    await w.webContents.executeJavaScript(`document.querySelector('[role=switch][aria-label="Share usage and crash reports"]')?.scrollIntoView({ block: "end" })`);
    await sleep(300);
  }],
  ["window-settings-update-ready", "Settings: an update is downloaded and ready, Restart to update", async (w) => { await settingsState(w, SETTINGS); await updateState(w, { version: "2.0.3", state: "ready", next: "2.0.4", percent: null, restartPending: false }); await click(w, "Settings", "[role=radio],[role=tab],button"); await reveal(w, "Morse 2.0.3"); }],
  ["window-settings-update-current", "Settings: Morse is up to date", async (w) => { await settingsState(w, SETTINGS); await updateState(w, { version: "2.0.3", state: "up-to-date", next: null, percent: null, restartPending: false }); await click(w, "Settings", "[role=radio],[role=tab],button"); await reveal(w, "Morse 2.0.3"); }],
];

// ---------------------------------------------------------------- driving

const sent = [];
ipcMain.on("morse:submit", (_e, p) => sent.push(["morse:submit", p]));
// The overlay window follows its card's height, keeping its bottom edge (main.js).
let overlayWin = null;
ipcMain.on("morse:size", (_e, { height }) => {
  sent.push(["morse:size", { height }]);
  if (!overlayWin || overlayWin.isDestroyed() || !Number.isFinite(height)) return;
  const b = overlayWin.getBounds();
  const h = Math.max(b.width === MINI_SIZE.width ? 40 : 120, Math.min(Math.round(height), OVERLAY_SIZE.height));
  if (h !== b.height) overlayWin.setBounds({ ...b, y: b.y + b.height - h, height: h });
});
// Minimize, as main.js does it: the small bar in the corner of the screen.
ipcMain.on("morse:minimize", (_e, p) => {
  sent.push(["morse:minimize", p]);
  if (!overlayWin || overlayWin.isDestroyed() || p?.on !== true) return;
  overlayWin.webContents.send("morse:mini", { on: true });
  overlayWin.setBounds(miniBounds({ x: 0, y: 0, width: W, height: H }));
});
ipcMain.handle("morse:end", (_e, p) => { sent.push(["morse:end", p]); return { ok: true }; });
for (const ch of ["morse:answer", "morse:keep", "morse:undo", "morse:cancel", "morse:close", "morse:mod", "morse:interactive", "features:action", "settings:ready", "morse:ready", "morse:settings", "update:restart", "update:check"]) ipcMain.on(ch, (_e, p) => sent.push([ch, p]));
let settingsNow = { ...SETTINGS };
ipcMain.handle("settings:set", (_e, patch) => (settingsNow = { ...settingsNow, ...patch }));
// The Keys page, as main.js answers it from the service (keys.list / set / remove). Values never come back.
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
let keysNow = { protection: "keychain", keys: SAVED_KEYS, providers: KEY_PROVIDERS };
ipcMain.handle("keys:list", () => keysNow);
// The open apps, as main.js lists them for the overlay (each with its own icon when it has one).
const OPEN_APPS = () => [
  { pid: 501, name: "Excalidraw", icon: TARGET.icon }, { pid: 502, name: "Figma" }, { pid: 503, name: "Slack" },
  { pid: 504, name: "Spotify" }, { pid: 505, name: "Notes" }, { pid: 506, name: "Visual Studio Code" },
];
// The overlay's sessions, as main.js lists them: newest first, each with how it is going.
const SESSIONS = () => [
  { id: "shot", pid: 501, name: "Excalidraw", icon: TARGET.icon, state: "working", request: "Keep every board I draw, and let me search them", current: true },
  { id: "s-figma", pid: 502, name: "Figma", state: "question", request: "Add a button that exports every frame as PNG" },
  { id: "s-slack", pid: 503, name: "Slack", state: "preview", request: "Let me schedule messages to send later" },
];
let sessionsNow = [];
ipcMain.handle("morse:apps", () => ({ apps: OPEN_APPS(), sessions: sessionsNow }));
ipcMain.on("morse:switch", (_e, p) => sent.push(["morse:switch", p]));
ipcMain.handle("keys:set", (_e, p) => { sent.push(["keys:set", { name: p?.name }]); return { ok: true, name: p?.name }; });
ipcMain.handle("keys:remove", (_e, p) => { sent.push(["keys:remove", p]); return { ok: true, revoked: [] }; });
// The Account page, as main.js answers it: each action is { ok }, and the state follows on account:state.
let accountNow = SIGNED_OUT;
ipcMain.handle("account:action", (e, p) => {
  sent.push(["account:action", p]);
  setTimeout(() => { if (!e.sender.isDestroyed()) e.sender.send("account:state", accountNow); }, 50);
  return p?.action === "sendCode" ? { ok: true, email: p.email } : { ok: true };
});

// As main.js does: morse:open, then this app's mods.
async function open(o, { mods = [], ...extra } = {}) {
  o.win.webContents.send("morse:open", { target: TARGET, capabilities: CAPS, settings: SETTINGS, sessionId: "shot", ...extra });
  o.win.webContents.send("morse:mods", { mods });
  await sleep(500);
}
// A kit Select opens on a pointer press, not a click.
async function openSelect(win, name) {
  if (await win.webContents.executeJavaScript(`!!document.querySelector("[data-slot=menu-trigger][aria-label=${JSON.stringify(name).slice(1,-1)}]")`)) return click(win, name, "[data-slot=menu-trigger]");
  const ok = await win.webContents.executeJavaScript(`(() => {
    const el = document.querySelector('[aria-label=${JSON.stringify(name)}]');
    if (!el) return false;
    const o = { bubbles: true, cancelable: true, pointerType: "mouse", button: 0, isPrimary: true };
    el.dispatchEvent(new PointerEvent("pointerdown", o)); el.dispatchEvent(new MouseEvent("mousedown", o));
    el.dispatchEvent(new PointerEvent("pointerup", o)); el.dispatchEvent(new MouseEvent("mouseup", o)); el.click();
    return true; })()`);
  if (!ok) throw new Error(`no select named "${name}"`);
  await sleep(900);
}
async function events(o, list) { for (const e of list) { o.win.webContents.send("session.event", ev(e)); await sleep(90); } await sleep(700); }
async function settingsState(w, s) { settingsNow = { ...s }; w.webContents.send("settings:state", s); await sleep(500); }
async function updateState(w, u) { w.webContents.send("update:state", u); await sleep(300); }
// Scroll the row with this title into view (the Morse window scrolls; the capture is what is on screen).
async function reveal(win, title) {
  await win.webContents.executeJavaScript(`[...document.querySelectorAll("h3")].find((h) => h.textContent.trim() === ${JSON.stringify(title)})?.scrollIntoView({ block: "end" })`);
  await sleep(300);
}
async function backendState(w, v) { w.webContents.send("morse:state", v); await sleep(600); }
async function accountPage(w, view) {
  accountNow = view;
  await settingsState(w, SETTINGS);
  await click(w, "Account", "[role=radio],[role=tab],button");
  w.webContents.send("account:state", view);
  await sleep(600);
}
// Type into a field named `name`, as a person would.
async function fill(win, name, text) {
  // By its aria-label, or by the label that names it (a kit Field). A screen
  // can take a moment to swap in: look for up to 3 seconds.
  const find = () => win.webContents.executeJavaScript(`(() => {
    const want = ${JSON.stringify(name)};
    const label = [...document.querySelectorAll("label")].find((l) => l.textContent.trim() === want);
    const el = document.querySelector('[aria-label=' + JSON.stringify(want) + ']') || (label?.htmlFor && document.getElementById(label.htmlFor));
    if (!el) return false; el.focus(); return true; })()`);
  let ok = await find();
  for (let i = 0; !ok && i < 15; i++) { await sleep(200); ok = await find(); }
  if (!ok) throw new Error(`no field named "${name}"`);
  await type(win, text);
}
async function type(win, text) { await win.webContents.insertText(text); await sleep(250); }
// The host presses the key and lets it go (keyDown, char, keyUp) in one step.
async function key(win, keyCode) {
  await win.webContents.sendInputEvent({ type: "keyDown", keyCode });
  await sleep(250);
}
// Press a control by its accessible name, as a person would (the page has no test hooks).
async function click(win, name, selector = "button,[role=menuitem],[role=radio]") {
  const ok = await win.webContents.executeJavaScript(`(() => {
    const want = ${JSON.stringify(name)};
    // A button's words, without its key hint (kbd).
    const words = (b) => { const c = b.cloneNode(true); c.querySelectorAll("kbd,[data-slot=kbd]").forEach((k) => k.remove()); return c.textContent || ""; };
    const el = [...document.querySelectorAll(${JSON.stringify(selector)})].find((b) => (b.getAttribute("aria-label") || words(b)).trim() === want);
    if (!el) return false; el.click(); return true; })()`);
  if (!ok) throw new Error(`no control named "${name}"`);
  await sleep(500);
}
// Let every animation finish so a shot shows the resting state.
async function settle(win) {
  await win.webContents.executeJavaScript(`Promise.race([
    Promise.all(document.getAnimations().filter(a => a.playState === "running" && a.effect?.getTiming?.().iterations !== Infinity).map(a => a.finished.catch(() => {}))),
    new Promise(r => setTimeout(r, 1500)),
  ]).then(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))))`);
}

// ---------------------------------------------------------------- capture

// A hidden Morse page draws the two captures onto a canvas (its CSP lets it load data: images).
let compositor = null;
async function layer(bottom, top, at) {
  if (!compositor) {
    compositor = new BrowserWindow({ show: false, width: 200, height: 200, frame: false });
    await compositor.loadURL(PARTS_URL);
  }
  const png = await compositor.webContents.executeJavaScript(`(async () => {
    const load = (src) => new Promise((ok, no) => { const i = new Image(); i.onload = () => ok(i); i.onerror = no; i.src = src; });
    const [a, b] = await Promise.all([load(${JSON.stringify(bottom.toDataURL())}), load(${JSON.stringify(top.toDataURL())})]);
    const c = document.createElement("canvas"); c.width = a.width; c.height = a.height;
    const g = c.getContext("2d"); g.drawImage(a, 0, 0); const k = a.width / ${W}; g.drawImage(b, ${JSON.stringify(at)}.x * k, ${JSON.stringify(at)}.y * k, ${JSON.stringify(at)}.width * k, ${JSON.stringify(at)}.height * k);
    return c.toDataURL("image/png"); })()`);
  return Buffer.from(png.split(",")[1], "base64");
}

async function save(name, what, buf) {
  const file = `${name}.png`;
  await fs.writeFile(path.join(OUT, file), buf);
  written.push([file, what]);
  console.log(`  ${file}`);
}

async function run() {
  await fs.mkdir(OUT, { recursive: true });

  for (const theme of ["light", "dark"]) {
    nativeTheme.themeSource = theme;

    // The real app the overlay is opened over: a blank board in this theme
    // (set on a first visit; Excalidraw reads it as it starts).
    const setup = new BrowserWindow({ x: 0, y: 0, width: W, height: H, show: false, frame: false });
    await setup.loadURL(APP_URL);
    await setup.webContents.executeJavaScript(`try { localStorage.clear(); localStorage.setItem("excalidraw-theme", ${JSON.stringify(theme)}) } catch {}`);
    setup.destroy();
    const target = new BrowserWindow({ x: 0, y: 0, width: W, height: H, show: true, frame: false });
    await target.loadURL(APP_URL);
    await sleep(4500);
    const backdrop = await target.webContents.capturePage();
    // The app's own icon, as main.js gets it from the app's bundle or executable: here, the page's.
    TARGET.icon ||= await target.webContents.executeJavaScript(`(async () => {
      const link = document.querySelector("link[rel~=icon][type='image/svg+xml'], link[rel~=icon]");
      if (!link) return undefined;
      const blob = await (await fetch(link.href)).blob();
      return await new Promise((ok) => { const r = new FileReader(); r.onload = () => ok(r.result); r.readAsDataURL(blob); });
    })()`).catch(() => undefined);

    if (OVERLAY.some(([n]) => n.includes(ONLY))) {
      for (const [name, what, act] of OVERLAY) {
        if (!name.includes(ONLY)) continue;
        const win = (overlayWin = createOverlayWindow({ BrowserWindow }));
        // Where main.js puts it: a box at the foot of the app's window.
        const work = { x: 0, y: 0, width: W, height: H };
        const screen = { getDisplayMatching: () => ({ workArea: work }), getPrimaryDisplay: () => ({ workArea: work }), getAllDisplays: () => [] };
        win.setBounds(overlayBoundsFor({ screen }, { bounds: work }, { platform: "darwin" }).bounds);
        await new Promise((r) => win.webContents.once("did-finish-load", r));
        win.show(); win.focus();
        await sleep(300);
        await act({ win });
        await settle(win);
        await sleep(200);
        await save(`${name}-${theme}`, what, await layer(backdrop, await win.webContents.capturePage(), win.getBounds()));
        win.destroy();
      }
    }
    target.destroy();

    for (const [name, what, act] of WINDOW) {
      if (!name.includes(ONLY)) continue;
      const w = new BrowserWindow({ width: SW, height: SH, show: true, frame: false, resizable: false });
      await w.loadURL(SETTINGS_URL);
      await sleep(300);
      await act(w);
      await settle(w);
      await save(`${name}-${theme}`, what, (await w.webContents.capturePage()).toPNG());
      w.destroy();
    }
  }

  const calls = [...new Set(sent.map(([c]) => c))].sort();
  console.log(`\nIPC the pages sent: ${calls.join(", ")}`);
  console.log(`Wrote ${written.length} files to ${OUT}`);
  app.quit();
}

app.whenReady().then(run).catch((e) => { console.error(e); app.exit(1); });
