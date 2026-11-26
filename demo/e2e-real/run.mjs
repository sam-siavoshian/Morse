#!/usr/bin/env node
// One feature, end to end, with the person's real Claude Code doing the work.
//
//   node demo/e2e-real/run.mjs archive    "Keep a searchable archive of everything I write here…" on a local site
//   node demo/e2e-real/run.mjs tabs       "Add a button that saves all my open tabs…" on Chromium itself
//
// What is real: a desktop session (Xvfb, D-Bus, the accessibility bus, a window
// manager), Chromium started the way a person starts it (no debugging port),
// the Morse service (src/service), the desktop shell (app/) with its bar, the
// agent runner and Claude Code (signed in on this machine), the `morse` tools,
// the adapters and the Morse Backend. What is scripted: the request text, the
// person's answers to the bar's prompts (always "yes"), Keep / Undo
// (session.keep, session.undo or, for a kept change, mods.remove: the calls the
// bar's buttons make), and the checks afterwards, which read the page
// over its DevTools endpoint and the feature's own database directly, never
// through anything the agent says. The bar's prompts are read from its
// accessibility tree and answered by pressing its own buttons (the shell starts
// with --force-renderer-accessibility, as a screen reader would turn it on);
// session.answer is only the fallback.
//
// Needs: Linux with Xvfb, dbus-launch, at-spi2-core, openbox, xcompmgr,
// xdotool, ImageMagick (docs/dev/testing.md); Playwright's Chromium; app/ui
// built and app/node_modules installed; `claude` signed in. Costs a real
// Claude Code run (tens of minutes, a few dollars of tokens).
//
// Env: MORSE_E2E_OUT   where logs, the Morse home and the Chromium profile go
//                      (default: a new folder under the OS temp dir)
//      MORSE_E2E_SHOTS where screenshots go (default docs/screenshots/v2)
//      MORSE_E2E_HOLD=1 leave everything running at the end, for a look around
//      MORSE_E2E_MAX_MIN   stop the agent after this many minutes (default 45)
//      MORSE_E2E_DISPLAY_FROM  first X display number to try (default 150)
//      MORSE_E2E_DRY=1  check the plumbing only: the agent is set to one that can't start
//      MORSE_E2E_REPLAY=<transcript.jsonl>  no model: replay the file writes and
//                       `morse` tool calls of a recorded Claude Code run (Claude
//                       Code keeps them in ~/.claude/projects/) through the same
//                       real service, adapters and backend, with the fake `claude`
//                       of tests/agent/fixtures. Checks what that run built.

import { spawn, execFileSync } from "node:child_process";
import { promises as fs, existsSync, mkdirSync, readdirSync, readFileSync, appendFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { createSite } from "./site/server.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, "..", "..");
const FEATURE = process.argv[2];
const REQUESTS = {
  archive: "Keep a searchable archive of everything I write here, and add a search box that finds old entries.",
  tabs: "Add a button that saves all my open tabs to a list I can reopen later.",
};
if (!REQUESTS[FEATURE]) { console.error("usage: node demo/e2e-real/run.mjs archive|tabs"); process.exit(2); }
const OUT = process.env.MORSE_E2E_OUT || path.join(os.tmpdir(), `morse-e2e-${FEATURE}-${Date.now().toString(36)}`);
const SHOTS = process.env.MORSE_E2E_SHOTS || path.join(ROOT, "docs", "screenshots", "v2");
const MAX_MIN = Number(process.env.MORSE_E2E_MAX_MIN) || 45;
const HOME = path.join(OUT, "home");
const PROFILE = path.join(OUT, "chromium-profile");
mkdirSync(HOME, { recursive: true }); mkdirSync(SHOTS, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const t0 = Date.now();
const stamp = () => `${((Date.now() - t0) / 1000).toFixed(0).padStart(5)}s`;
const LOG = path.join(OUT, "run.log");
const log = (...a) => { const line = `${stamp()} ${a.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" ")}`; console.log(line); appendFileSync(LOG, line + "\n"); };
const results = [];
const check = (name, ok, detail = "") => { results.push({ name, ok: !!ok, detail }); log(ok ? "PASS" : "FAIL", name, detail); return !!ok; };
const kids = [];
let env = { ...process.env, MORSE_HOME: HOME };
const start = (file, args, { out, ...opts } = {}) => {
  const fd = out ? (mkdirSync(path.dirname(out), { recursive: true }), out) : null;
  const c = spawn(file, args, { env, stdio: ["ignore", fd ? "pipe" : "ignore", fd ? "pipe" : "ignore"], ...opts });
  if (fd) { c.stdout.on("data", (d) => appendFileSync(fd, d)); c.stderr.on("data", (d) => appendFileSync(fd, d)); }
  c.on("error", (e) => log("spawn", file, e.message));
  kids.push(c);
  return c;
};
const sh = (file, args, opts = {}) => { try { return execFileSync(file, args, { env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 20000, ...opts }); } catch { return ""; } };
async function until(what, fn, ms = 30000, every = 200) {
  const end = Date.now() + ms;
  for (;;) {
    let v = null;
    try { v = await fn(); } catch {}
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(every);
  }
}

// ---------------------------------------------------------------- the desktop
async function desktop() {
  if (process.env.MORSE_E2E_DISPLAY) { env.DISPLAY = process.env.MORSE_E2E_DISPLAY; return; }
  let n = Number(process.env.MORSE_E2E_DISPLAY_FROM) || 150; // away from other desktops on this machine
  while (existsSync(`/tmp/.X11-unix/X${n}`)) n++;
  env.DISPLAY = `:${n}`;
  // 3200x2000 pixels at a device scale of 2: a 1600x1000 desktop, captured sharp.
  start("Xvfb", [env.DISPLAY, "-screen", "0", "3200x2000x24", "-nolisten", "tcp"]);
  await until("the X server", () => sh("xdpyinfo", ["-display", env.DISPLAY]).includes("dimensions"));
  const bus = sh("dbus-launch", ["--sh-syntax"]);
  env.DBUS_SESSION_BUS_ADDRESS = /DBUS_SESSION_BUS_ADDRESS='([^']+)'/.exec(bus)?.[1];
  const busPid = Number(/DBUS_SESSION_BUS_PID=(\d+)/.exec(bus)?.[1]);
  if (busPid) kids.push({ kill: () => { try { process.kill(busPid); } catch {} } });
  start("/usr/libexec/at-spi-bus-launcher", ["--launch-immediately"]);
  await until("accessibility on", () => sh("dbus-send", ["--session", "--dest=org.a11y.Bus", "--print-reply", "/org/a11y/bus",
    "org.freedesktop.DBus.Properties.Set", "string:org.a11y.Status", "string:IsEnabled", "variant:boolean:true"]).includes("method return") || null, 10000);
  start("openbox", []);
  start("xcompmgr", []);
  log("desktop", env.DISPLAY);
}

// ---------------------------------------------------------------- Chromium
function chromiumExe() {
  const base = process.env.PLAYWRIGHT_BROWSERS_PATH || path.join(os.homedir(), ".cache", "ms-playwright");
  for (const d of existsSync(base) ? readdirSync(base).filter((n) => /^chromium-\d+$/.test(n)).sort().reverse() : []) {
    const exe = path.join(base, d, "chrome-linux64", "chrome");
    if (existsSync(exe)) return exe;
  }
  throw new Error("Playwright's Chromium isn't installed");
}
const CHROME = chromiumExe();
// How the person starts their browser. As root on Linux Chromium needs
// --no-sandbox; accessibility on so its controls are published.
const chromeArgs = (urls) => [
  ...(process.getuid?.() === 0 ? ["--no-sandbox", "--test-type"] : []),
  "--force-renderer-accessibility", "--force-device-scale-factor=2", "--no-first-run", "--no-default-browser-check",
  "--disable-features=Translate", "--password-store=basic",
  `--user-data-dir=${PROFILE}`, "--window-position=40,30", "--window-size=1500,920", ...urls,
];
function startChromium(urls) {
  // Not a child of this script's process tree in spirit: the person started it.
  const c = start(CHROME, chromeArgs(urls), { detached: true });
  return c.pid;
}
// The browser's main process for our profile (it changes when Morse reopens it).
function chromiumPid() {
  for (const d of readdirSync("/proc").filter((n) => /^\d+$/.test(n))) {
    let cmd = "";
    try { cmd = readFileSync(`/proc/${d}/cmdline`, "utf8"); } catch { continue; }
    if (cmd.includes(`--user-data-dir=${PROFILE}`) && !cmd.includes("--type=")) return Number(d);
  }
  return null;
}
const debugPort = (pid) => { try { return Number(/--remote-debugging-port=(\d+)/.exec(readFileSync(`/proc/${pid}/cmdline`, "utf8"))?.[1]) || null; } catch { return null; } };
// The desktop shell's main process (Electron), and the buttons its windows show
// right now, read from the accessibility tree the way a screen reader sees them.
// It is the child of the `electron` launcher this script started (another
// Morse shell may be running on this machine, on another desktop).
let shellLauncher = null;
function shellMainPid() {
  if (!shellLauncher?.pid) return null;
  for (const d of readdirSync("/proc").filter((n) => /^\d+$/.test(n))) {
    try {
      if (Number(/^PPid:\s*(\d+)/m.exec(readFileSync(`/proc/${d}/status`, "utf8"))?.[1]) !== shellLauncher.pid) continue;
      if (!readFileSync(`/proc/${d}/cmdline`, "utf8").includes("--type=")) return Number(d);
    } catch {}
  }
  return null;
}
let AX = null;
async function shellButtons() {
  AX ||= await import(path.join(ROOT, "src/adapters/ui/ax.js"));
  const pid = shellMainPid();
  if (!pid) return [];
  // The accessibility bus is this desktop's (env), not the one this script started in.
  const t = await AX.readTree({ pid, platform: "linux" }, { run: (f, a, o = {}) => AX.defaultRun(f, a, { ...o, env }) });
  return t.ok ? AX.findNodes(t.tree, "", { role: "push button", limit: 300 }).filter((n) => n.bounds?.width > 0) : [];
}
const clickAt = async (b) => {
  sh("xdotool", ["mousemove", "--sync", String(Math.round(b.x + b.width / 2)), String(Math.round(b.y + b.height / 2))]);
  await sleep(200); sh("xdotool", ["click", "1"]);
};
const chromeWindow = (pid) => sh("xdotool", ["search", "--onlyvisible", "--pid", String(pid)]).trim().split(/\s+/).filter(Boolean).pop() || null;

// ---------------------------------------------------------------- reading the page (the checks)
async function targets(port) { return (await fetch(`http://127.0.0.1:${port}/json/list`)).json(); }
async function cdp(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = () => j(new Error("devtools socket")); });
  let id = 0; const wait = new Map();
  const events = [];
  ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id && wait.has(d.id)) { wait.get(d.id)(d); wait.delete(d.id); } else if (d.method) events.push(d); };
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const n = ++id; wait.set(n, (d) => (d.error ? reject(new Error(d.error.message)) : resolve(d.result)));
    ws.send(JSON.stringify({ id: n, method, params }));
  });
  const evaluate = async (expression) => {
    const r = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  };
  const click = async (x, y) => {
    for (const type of ["mousePressed", "mouseReleased"]) await send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 });
  };
  const key = async (k, code = k, keyCode = 13) => {
    await send("Input.dispatchKeyEvent", { type: "keyDown", key: k, code, windowsVirtualKeyCode: keyCode, ...(k === "Enter" && { text: "\r" }) });
    await send("Input.dispatchKeyEvent", { type: "keyUp", key: k, code, windowsVirtualKeyCode: keyCode });
  };
  return { send, evaluate, click, key, events, close: () => ws.close() };
}
async function pageFor(port, test) {
  const t = await until("the page", async () => (await targets(port)).find((x) => x.type === "page" && test(x.url)), 15000);
  return cdp(t.webSocketDebuggerUrl);
}
// Every element in the page and its open shadow roots, as a JS snippet.
const ALL = `(function all(root, out = []) { for (const el of root.querySelectorAll("*")) { out.push(el); if (el.shadowRoot) all(el.shadowRoot, out); } return out; })(document)`;
// The first VISIBLE element matching `filter`, scrolled into view, with its centre.
const VISIBLE = `(el) => { const r = el.getBoundingClientRect?.(); return !!r && r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden"; }`;
const boxOf = (filter) => `(() => { const el = ${ALL}.filter(${VISIBLE}).find(${filter}); if (!el) return null; el.scrollIntoView({ block: "center" }); const r = el.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2, tag: el.tagName, text: (el.innerText || el.value || el.placeholder || el.getAttribute("aria-label") || "").slice(0, 80) }; })()`;

// ---------------------------------------------------------------- the feature's own data (the checks)
function featureData() {
  const db = path.join(HOME, "backend", "data", "db");
  const files = [path.join(HOME, "backend", "data", "server.sqlite"), ...(existsSync(db) ? readdirSync(db).filter((f) => f.endsWith(".sqlite")).map((f) => path.join(db, f)) : [])];
  const out = {};
  for (const f of files.filter(existsSync)) {
    let d;
    try { d = new DatabaseSync(f, { readOnly: true }); } catch { continue; }
    try {
      for (const { name } of d.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all()) {
        if (/^(_morse|jobs|events)/.test(name) && f.endsWith("server.sqlite") && name !== "kv") continue;
        out[`${path.basename(f)}:${name}`] = d.prepare(`SELECT * FROM "${name}"`).all();
      }
    } finally { d.close(); }
  }
  return out;
}
const dataHas = (needle) => Object.entries(featureData()).filter(([, rows]) => JSON.stringify(rows).includes(needle)).map(([k]) => k);
async function backendFeatures() {
  try {
    const m = JSON.parse(readFileSync(path.join(HOME, "backend", "manager.json"), "utf8"));
    const tok = readFileSync(path.join(HOME, "backend", "token"), "utf8").trim();
    const r = await fetch(`${m.url}/features`, { headers: { authorization: `Bearer ${tok}` } });
    const j = await r.json();
    return (Array.isArray(j) ? j : j.features || []).map((f) => f.id || f);
  } catch { return null; }
}

// ---------------------------------------------------------------- screenshots
function shot(name, { pid = chromiumPid() } = {}) {
  const file = path.join(SHOTS, `e2e-${FEATURE}-${name}.png`);
  const wid = pid && chromeWindow(pid);
  const g = wid && /X=(-?\d+)\s+Y=(-?\d+)\s+WIDTH=(\d+)\s+HEIGHT=(\d+)/s.exec(sh("xdotool", ["getwindowgeometry", "--shell", wid]));
  const crop = g ? ["-crop", `${g[3]}x${g[4]}+${Math.max(0, g[1])}+${Math.max(0, g[2])}`, "+repage"] : [];
  sh("import", ["-silent", "-window", "root", ...crop, file]);
  log("screenshot", path.relative(ROOT, file));
}

// ---------------------------------------------------------------- the run
const { createClient, ping } = await import(path.join(ROOT, "src/service/client.js"));
const SOCK = path.join(HOME, "service.sock");
const state = { out: OUT, home: HOME, profile: PROFILE, feature: FEATURE };
const saveState = () => writeFileSync(path.join(OUT, "state.json"), JSON.stringify(state, null, 2));

async function main() {
  log("out", OUT);
  await desktop();
  state.display = env.DISPLAY; state.dbus = env.DBUS_SESSION_BUS_ADDRESS;

  // The person's site.
  const site = createSite();
  await new Promise((r) => site.listen(0, "127.0.0.1", r));
  const SITE = `http://127.0.0.1:${site.address().port}`;
  state.site = SITE;
  // The tabs to save: two on the site, one on another origin (the same server
  // as "localhost"), so "all my open tabs" isn't only one site's.
  const READS = [`${SITE}/read/lentil-soup-recipe`, `${SITE}/read/trail-map-of-the-ridge`, `${SITE.replace("127.0.0.1", "localhost")}/read/notes-on-tide-pools`];
  const urls = FEATURE === "archive" ? [`${SITE}/`] : READS;

  if (process.env.MORSE_E2E_REPLAY) replay(process.env.MORSE_E2E_REPLAY, SITE);
  // Morse: the service, then the desktop shell (it would start the service itself).
  start(process.execPath, [path.join(ROOT, "src/service/index.js")], { out: path.join(OUT, "service.out") });
  await until("the Morse service", async () => (await ping({ socketPath: SOCK })).up);
  const client = createClient({ socketPath: SOCK });
  await client.open();
  await client.call("subscribe");
  const doc = await client.call("doctor").catch(() => null);
  log("doctor", (doc?.rows || doc || []).map?.((r) => `${r.label}:${r.ok ? "ok" : "no"}`).join(" ") || doc);

  // The browser, as the person starts it.
  startChromium(urls);
  const pid0 = await until("Chromium", () => chromiumPid());
  await until("Chromium's window", () => chromeWindow(pid0), 30000);
  state.chromiumPid = pid0; saveState();
  await sleep(2500);

  shellLauncher = start(path.join(ROOT, "app", "node_modules", ".bin", "electron"), [...(process.getuid?.() === 0 ? ["--no-sandbox"] : []), "--force-device-scale-factor=2", "--force-renderer-accessibility", path.join(ROOT, "app")], { out: path.join(OUT, "shell.out") });
  await until("the shell's shortcut", () => (existsSync(path.join(OUT, "shell.out")) && /shortcut .* registered/.test(readFileSync(path.join(OUT, "shell.out"), "utf8"))) || null, 40000);

  // A plumbing check that spends no tokens: an agent that can't start.
  if (process.env.MORSE_E2E_DRY) await client.call("settings.set", { agent: "api" });

  // ---- events
  const events = [];
  let sid = null;
  const waiters = new Set();
  const usage = [];
  client.on((method, params) => {
    if (method === "ui.overlay") { appendFileSync(path.join(OUT, "events.jsonl"), JSON.stringify({ t: Date.now() - t0, method, params }) + "\n"); return; }
    if (method !== "session.event") return;
    if (!sid) sid = params.sessionId;
    if (params.sessionId !== sid) return;
    const ev = params.event;
    events.push(ev);
    appendFileSync(path.join(OUT, "events.jsonl"), JSON.stringify({ t: Date.now() - t0, ...ev }) + "\n");
    const brief = ev.type === "tool" ? `${ev.name} — ${ev.label}` : ev.type === "progress" ? ev.line : ev.type === "preview" ? `parts: ${(ev.mod?.parts || []).map((p) => p.kind + (p.feature ? `:${p.feature}` : "")).join(", ")}` : JSON.stringify(ev).slice(0, 400);
    log("event", ev.type, brief);
    if (ev.usage) usage.push(ev.usage);
    for (const w of waiters) w(ev);
  });
  const next = (pred, ms) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => { waiters.delete(on); reject(new Error("timed out waiting for the agent")); }, ms);
    const on = (ev) => { if (pred(ev)) { clearTimeout(timer); waiters.delete(on); resolve(ev); } };
    waiters.add(on);
  });

  // ---- the person presses the shortcut over Chromium and types the request.
  const wid = chromeWindow(pid0);
  sh("xdotool", ["windowactivate", "--sync", wid]);
  await sleep(500);
  sh("xdotool", ["key", "--clearmodifiers", "ctrl+shift+space"]);
  await until("the bar's session", async () => (await client.call("session.list")).length > 0, 20000);
  sid = (await client.call("session.list"))[0].id;
  state.sessionId = sid; saveState();
  await sleep(1500);
  shot("bar-open");
  log("the bar's buttons (accessibility):", JSON.stringify((await shellButtons().catch((e) => [e.message])).map((b) => b.name ?? b)), "shell pid", shellMainPid());
  sh("xdotool", ["type", "--delay", "12", REQUESTS[FEATURE]]);
  await sleep(400);
  shot("bar-typed");
  sh("xdotool", ["key", "Return"]);
  const typed = await next((e) => e.type === "progress", 8000).then(() => true, () => false);
  if (!typed) {
    log("the bar didn't take the typed request; sending it the way the bar does (session.request)");
    await client.call("session.request", { sessionId: sid, text: REQUESTS[FEATURE] });
  }

  // ---- the agent works; the person answers what the bar asks.
  const runStart = Date.now();
  let workingShot = false;
  const answered = new Set();
  const finished = new Promise((resolve) => {
    waiters.add(async function on(ev) {
      if (ev.type === "tool" && !workingShot && Date.now() - runStart > 45_000) { workingShot = true; shot("bar-working"); }
      if (ev.type === "permission" && !answered.has(ev.id)) {
        answered.add(ev.id);
        // The person reads the prompt. Meanwhile the agent may keep calling
        // tools; the prompt must stay on the bar (bug 6 of the first runs).
        const at = events.length;
        await sleep(4000);
        const later = events.slice(at + 1).filter((e) => e.type === "tool" || e.type === "progress").length;
        const buttons = await shellButtons().catch(() => []);
        const notNow = buttons.find((b) => /not now/i.test(b.name || ""));
        const allow = notNow && buttons.filter((b) => b !== notNow && Math.abs(b.bounds.y - notNow.bounds.y) < 30).sort((a, b) => a.bounds.x - b.bounds.x)[0];
        shot(`bar-permission-${ev.permission?.kind || "ask"}`);
        check(`the bar shows the "${ev.permission?.kind || "ask"}" prompt (agent events while it waited: ${later})`, notNow && allow, JSON.stringify(buttons.map((b) => b.name)).slice(0, 300));
        state.permissions = [...(state.permissions || []), { kind: ev.permission?.kind, visible: !!(notNow && allow), eventsWhileWaiting: later }];
        log("person", "allows", ev.permission?.kind, allow ? `by pressing "${allow.name}" in the bar` : "(no button found; answering the way the bar does)");
        if (allow) { await clickAt(allow.bounds); await sleep(2500); }
        // If the press didn't reach the service, answer the way the bar does.
        // "No question is waiting" means the press worked.
        await client.call("session.answer", { sessionId: sid, id: ev.id, grant: true }).then(
          () => log("the bar's button didn't answer; answered through session.answer"),
          (e) => log("answer:", e.message, allow ? "(the bar's button answered it)" : ""));
      }
      if (ev.type === "question" && !answered.has(ev.id)) {
        answered.add(ev.id);
        await sleep(900); shot("bar-question");
        const answer = ev.choices?.[0] || "Whatever you think works best.";
        await sleep(1200);
        log("person", "answers", answer);
        await client.call("session.answer", { sessionId: sid, id: ev.id, answer }).catch((e) => log("answer", e.message));
      }
      if (ev.type === "done" || ev.type === "error" || ev.type === "cancelled") { waiters.delete(on); resolve(ev); }
    });
  });
  const limit = sleep(MAX_MIN * 60_000).then(() => ({ type: "timeout" }));
  const end = await Promise.race([finished, limit]);
  state.agentMinutes = +((Date.now() - runStart) / 60000).toFixed(1);
  state.usage = usage; state.end = end; saveState();
  if (end.type === "timeout") { log("stopping the agent: over", MAX_MIN, "minutes"); await client.call("session.cancel", { sessionId: sid }).catch(() => {}); }
  log("agent finished", end.type, `${state.agentMinutes} min`, JSON.stringify(usage));
  await sleep(1500);
  shot("bar-done");
  const preview = [...events].reverse().find((e) => e.type === "preview")?.mod || end.mod || null;
  state.preview = preview; saveState();
  await copyFeatureCode(sid);
  check("the agent finished with a live preview", end.type === "done" && preview, end.message || end.summary || "");
  if (!preview) return;
  check("the preview has a Morse Backend part", preview.parts.some((p) => p.kind === "backend"), JSON.stringify(preview.parts.map((p) => p.kind)));

  if (FEATURE === "archive") await verifyArchive({ client, sid, SITE });
  else await verifyTabs({ client, sid, SITE, READS });
}

async function writeEntries(port, SITE, texts) {
  const page = await pageFor(port, (u) => u.startsWith(SITE + "/") && !u.includes("/read/"));
  // What the page says while it works (its console and errors), for the log.
  await page.send("Runtime.enable").catch(() => {});
  const probe = await page.evaluate(`typeof __morseBackendCall !== "function" ? "no Morse bridge in the page" : Promise.race([__morseBackendCall("_probe", "/", {}).then((r) => "answered: " + JSON.stringify(r).slice(0, 120), (e) => "answered: " + e.message), new Promise((r) => setTimeout(() => r("no answer in 5s"), 5000))])`).catch((e) => e.message);
  log("page → Morse Backend path:", probe);
  try {
    for (const text of texts) {
      const box = await page.evaluate(`(() => { const r = document.getElementById("text").getBoundingClientRect(); return { x: r.x + 20, y: r.y + 20 }; })()`);
      await page.click(box.x, box.y);
      await page.send("Input.insertText", { text });
      const post = await page.evaluate(`(() => { const r = document.getElementById("post").getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
      await page.click(post.x, post.y);
      await until("the entry to post", () => page.evaluate(`document.getElementById("text").value === ""`), 5000);
      await sleep(400);
    }
    await sleep(1500);
    const said = page.events.filter((e) => /consoleAPICalled|exceptionThrown/.test(e.method)).map((e) => e.method === "Runtime.exceptionThrown" ? `exception: ${e.params.exceptionDetails?.exception?.description || e.params.exceptionDetails?.text}` : `${e.params.type}: ${(e.params.args || []).map((a) => a.value ?? a.description).join(" ")}`);
    if (said.length) log("the page said:\n  " + said.slice(0, 20).join("\n  "));
  } finally { page.close(); }
}

async function searchFor(port, SITE, word, label) {
  const page = await pageFor(port, (u) => u.startsWith(SITE + "/") && !u.includes("/read/"));
  try {
    const box = await until("a search box in the page", () => page.evaluate(boxOf(`(el) => (el.tagName === "INPUT" || el.tagName === "TEXTAREA") && el.id !== "text" && (el.type === "search" || /search|find|archive/i.test((el.placeholder || "") + (el.getAttribute("aria-label") || "") + (el.name || "") + (el.id || "")))`)), 15000).catch(() => null);
    if (!check(`${label}: the page has a search box`, box, box ? `${box.tag} "${box.text}"` : "none found")) return false;
    await page.click(box.x, box.y);
    await page.evaluate(`(() => { const el = document.activeElement?.shadowRoot?.activeElement || document.activeElement; if (el && "value" in el) el.value = ""; })()`);
    await page.send("Input.insertText", { text: word });
    await page.key("Enter");
    await sleep(2500);
    // The old entry is no longer among the five the site shows: it can only come from the archive.
    const found = await page.evaluate(`(() => { const shown = document.getElementById("entries")?.innerText || ""; const all = ${ALL}.filter((el) => !el.closest?.("#entries") && el.id !== "text").map((el) => el.shadowRoot ? el.shadowRoot.textContent : "").join(" ") + " " + [...document.body.children].filter((el) => !el.contains(document.getElementById("entries"))).map((e) => e.innerText).join(" ") + " " + [...document.querySelectorAll("main > *")].filter((e) => e.id !== "entries").map((e) => e.innerText).join(" "); return { inRecent: shown.includes(${JSON.stringify(word)}), elsewhere: all.includes(${JSON.stringify(word)}) }; })()`);
    return check(`${label}: searching "${word}" finds the old entry`, found.elsewhere && !found.inRecent, JSON.stringify(found));
  } finally { page.close(); }
}

async function verifyArchive({ client, sid, SITE }) {
  const review = kitReview(state.preview.parts);
  check("the AI's page code uses the kit as briefed", state.preview.parts.some((p) => p.kind === "web") && !review.issues.length, JSON.stringify(review));
  let pid = chromiumPid(), port = debugPort(pid);
  check("Chromium is reachable for the checks (Morse reopened it with a local debugging port)", port, `pid ${pid}`);
  if (!port) return;
  const texts = [
    "Saw a grey heron standing in the shallows at Miller Lake.",
    "Fixed the squeaky hinge on the back gate.",
    "Lunch with Priya; she recommended a book about bridges.",
    "Ran 5 km before the rain started.",
    "Planted the garlic in the north bed.",
    "Called the plumber about the kitchen tap.",
    "Finished the jigsaw puzzle of the harbour.",
  ];
  await writeEntries(port, SITE, texts);
  shot("page-entries");
  check("each entry written is stored by the Morse feature", texts.every((t) => dataHas(t).length), JSON.stringify(texts.map((t) => dataHas(t))));
  await searchFor(port, SITE, "heron", "preview");
  shot("search-preview");
  // Reload.
  const page = await pageFor(port, (u) => u.startsWith(SITE + "/"));
  await page.send("Page.reload"); page.close();
  await sleep(3000);
  await searchFor(port, SITE, "hinge", "after a reload");

  // Keep, then the bar goes away (the shortcut again closes it).
  const kept = await client.call("session.keep", { sessionId: sid });
  log("kept", kept.id, kept.title);
  await sleep(1500);
  shot("bar-kept");
  sh("xdotool", ["key", "--clearmodifiers", "ctrl+shift+space"]);
  await sleep(3000);
  check("kept: the mod is saved", (await client.call("mods.list")).some((m) => m.id === kept.id && m.active !== false));
  const page2 = await pageFor(port, (u) => u.startsWith(SITE + "/"));
  await page2.send("Page.reload"); page2.close();
  await sleep(3000);
  await writeEntries(port, SITE, ["Found an old postcard from Lisbon in the drawer."]);
  await searchFor(port, SITE, "heron", "kept, after a reload");
  check("kept: a new entry is archived", dataHas("postcard from Lisbon").length);

  // Restart Chromium the way the person would: close it, open it again.
  process.kill(pid, "SIGTERM");
  await until("Chromium to close", () => !chromiumPid(), 15000);
  log("Chromium closed; the person opens it again");
  startChromium([`${SITE}/`]);
  pid = await until("Chromium", () => chromiumPid());
  await until("Chromium's window", () => chromeWindow(pid), 30000);
  // The watcher brings saved mods back when the app starts.
  const back = await until("the mod to come back", async () => {
    port = debugPort(chromiumPid());
    if (!port) return null;
    const p = await pageFor(port, (u) => u.startsWith(SITE + "/"));
    try { return await p.evaluate(boxOf(`(el) => el.tagName === "INPUT" && el.id !== "text"`)); } finally { p.close(); }
  }, 90000, 1000).catch(() => null);
  check("after a Chromium restart: the feature comes back", back, port ? "" : "Chromium has no debugging port after the restart");
  if (back) {
    await searchFor(port, SITE, "heron", "after a Chromium restart");
    shot("search-after-restart");
  }
  log("service log tail:\n" + sh("tail", ["-n", "30", path.join(HOME, "logs", "service.log")]));
}

// How the AI's page code uses Morse's kit (bug 9 of the first runs): a JSON
// body arrives parsed; only what goes through the kit, or is registered with
// morse.cleanup, is undone.
function kitReview(parts) {
  const js = parts.filter((p) => p.kind === "web" && p.js).map((p) => p.js).join("\n");
  const issues = [];
  if (/JSON\.parse\([^)]*\.body/.test(js)) issues.push("JSON.parse of a reply body");
  if (/\bmorse\.onRevert\b/.test(js)) issues.push("morse.onRevert (doesn't exist)");
  const raw = (re) => (js.match(re) || []).length;
  const cleanups = raw(/\bmorse\.cleanup\(/g);
  for (const [what, re] of [["addEventListener", /(?<!morse\.on\()(?<![.\w]on\()\baddEventListener\(/g], ["MutationObserver", /new MutationObserver\(/g], ["setInterval", /(?<!morse\.)\bsetInterval\(/g]]) {
    const n = raw(re);
    if (n && !cleanups) issues.push(`${n} plain ${what} with no morse.cleanup`);
  }
  const kit = [...new Set((js.match(/\bmorse\.(\w+)/g) || []))];
  return { issues, kit, cleanups };
}

async function verifyTabs({ client, sid, SITE, READS }) {
  let pid = chromiumPid(), port = debugPort(pid);
  const parts = state.preview.parts;
  const ui = parts.some((p) => p.kind === "ui"), web = parts.some((p) => p.kind === "web");
  log("the control is", ui ? "drawn over the window (ui)" : "", web ? "in pages (web)" : "");
  const declared = parts.filter((p) => p.kind === "web" && Array.isArray(p.program)).flatMap((p) => p.program);
  check("the AI declared the program capability (tabs.list and tabs.open) on its web part", declared.includes("tabs.list") && declared.includes("tabs.open"), JSON.stringify(declared));
  const review = kitReview(parts);
  log("kit use:", JSON.stringify(review));
  const ax = await import(path.join(ROOT, "src/adapters/ui/ax.js"));
  const shellPid = shellMainPid;
  // Find and press a control whose label matches `re`: a drawn part first, then the pages.
  async function pressOnce(re, what, not = null) {
    if (ui) {
      const sp = shellPid();
      const node = sp && await until(`${what} on the parts window`, async () => {
        const t = await ax.readTree({ pid: sp, platform: "linux" }, { run: (f, a, o = {}) => ax.defaultRun(f, a, { ...o, env }) });
        return t.ok ? ax.findNodes(t.tree, "", { role: "push button", limit: 200 }).find((n) => re.test(n.name || "") && n.bounds?.width > 0) : null;
      }, 10000).catch(() => null);
      if (node) {
        await clickAt(node.bounds);
        log("pressed", what, `"${node.name}" (drawn over the window)`);
        return true;
      }
    }
    if (port) {
      for (const t of (await targets(port)).filter((x) => x.type === "page")) {
        const p = await cdp(t.webSocketDebuggerUrl);
        // A control's words: its text, label and tooltip (an icon button has only a tooltip).
        const match = `(el) => (el.tagName === "BUTTON" || el.getAttribute?.("role") === "button" || el.tagName === "A") && ((w) => ${re}.test(w) && !(${not || "/$^/"}).test(w))([el.innerText, el.getAttribute("aria-label"), el.title].filter(Boolean).join(" "))`;
        try {
          const b = await p.evaluate(boxOf(match));
          if (b) { await p.send("Page.bringToFront"); await sleep(300); const b2 = await p.evaluate(boxOf(match)) || b; await p.click(b2.x, b2.y); log("pressed", what, `"${b2.text}" in ${t.url}`); return true; }
        } catch {} finally { p.close(); }
      }
    }
    return false;
  }
  // The control may sit in a panel behind a toggle: open it when it doesn't show.
  // The panel's toggle is never the save control itself (pressing that saves again).
  const SAVE = /^\W*save\b|save (all|open|tabs)/i, REOPEN = /reopen|restore|open all|^\W*open\b/i;
  const press = async (re, what, toggle = /tabs?|lists?|saved|sessions?/i) =>
    (await pressOnce(re, what)) || ((await pressOnce(toggle, `the panel (for ${what})`, SAVE)) && (await sleep(1000), await pressOnce(re, what)));
  const pages = async () => (await targets(port)).filter((x) => x.type === "page").map((x) => x.url);
  // How many stored rows mention each tab's address.
  const mentions = () => READS.map((u) => Object.values(featureData()).flat().filter((row) => JSON.stringify(row).includes(u)).length);
  const pageSays = async (url, re) => {
    const t = (await targets(port)).find((x) => x.type === "page" && x.url === url); if (!t) return false;
    const p = await cdp(t.webSocketDebuggerUrl);
    try { return await p.evaluate(`${ALL}.some((el) => ${re}.test((el.shadowRoot ? el.shadowRoot.textContent : el.innerText) || ""))`); } catch { return false; } finally { p.close(); }
  };
  // Close the saved tabs (the person keeps one tab of their own open, since
  // closing every tab would quit the browser), then reopen them with ONE press.
  async function closeAndReopen(label) {
    for (const t of (await targets(port)).filter((x) => x.type === "page" && READS.includes(x.url))) await fetch(`http://127.0.0.1:${port}/json/close/${t.id}`);
    await until("the saved tabs to close", async () => !(await pages()).some((u) => READS.includes(u)), 8000).catch(() => {});
    log(`${label}: open pages after closing`, await pages());
    const again = await press(REOPEN, "reopen");
    if (!check(`${label}: there is a reopen control`, again)) return false;
    const back = await until("the tabs to come back", async () => { const u = await pages(); return READS.every((r) => u.includes(r)) ? u : null; }, 12000).catch(() => null);
    const now = await pages();
    return check(`${label}: one press reopens ALL ${READS.length} saved tabs`, back, `${READS.filter((r) => now.includes(r)).length}/${READS.length} back: ${JSON.stringify(now)}`);
  }

  shot("control-preview");
  const before = JSON.stringify(featureData());
  const m0 = mentions();
  if (!check("there is a save-tabs control", await press(SAVE, "save"), "")) return;
  await until("the saved tabs in the feature's data", () => mentions().every((n, i) => n > m0[i]), 8000).catch(() => {});
  const m1 = mentions();
  check("pressing it stores every open tab (both sites) in the Morse feature's database", m1.every((n, i) => n > m0[i]), `rows mentioning each tab: before ${JSON.stringify(m0)}, after ${JSON.stringify(m1)}`);
  // Show the saved list (a panel may need its toggle) for the screenshot.
  const listShown = () => until("the saved list", () => pageSays(READS[0], REOPEN), 3000).catch(() => false);
  // (A toggle may first close a panel that shows only "Saved", so up to twice.)
  for (let i = 0; i < 2 && !(await listShown()); i++) await pressOnce(/tabs?|lists?|saved|sessions?/i, "the saved lists", SAVE);
  await sleep(800);
  shot("saved-list");
  // A tab of the person's own, then close the saved ones and reopen.
  await fetch(`http://127.0.0.1:${port}/json/new?${encodeURIComponent(SITE + "/")}`, { method: "PUT" });
  await sleep(2500);
  if (await closeAndReopen("preview")) { await sleep(1500); shot("all-reopened"); }

  // Keep.
  const kept = await client.call("session.keep", { sessionId: sid });
  log("kept", kept.id, kept.title);
  await sleep(1500);
  sh("xdotool", ["key", "--clearmodifiers", "ctrl+shift+space"]);
  await sleep(3000);
  check("kept: the mod is saved, with its program capability", (await client.call("mods.list")).some((m) => m.id === kept.id && m.active !== false && m.parts.some((p) => p.program?.includes("tabs.open"))));

  // Restart Chromium the way the person would: close it, open it again.
  process.kill(pid, "SIGTERM");
  await until("Chromium to close", () => !chromiumPid(), 15000);
  log("Chromium closed; the person opens it again");
  startChromium([`${SITE}/`]);
  pid = await until("Chromium", () => chromiumPid());
  await until("Chromium's window", () => chromeWindow(pid), 30000);
  const backAfter = await until("the feature to come back", async () => {
    port = debugPort(chromiumPid());
    if (!port) return null;
    for (const t of (await targets(port)).filter((x) => x.type === "page")) {
      const p = await cdp(t.webSocketDebuggerUrl);
      try { if (await p.evaluate(`${ALL}.some((el) => (el.tagName === "BUTTON") && /save|tabs?|lists?/i.test(el.innerText || el.getAttribute("aria-label") || ""))`)) return t.url; } catch {} finally { p.close(); }
    }
    return null;
  }, 90000, 1000).catch(() => null);
  pid = chromiumPid();
  check("after a Chromium restart: the feature comes back", backAfter, port ? String(backAfter) : "Chromium has no debugging port after the restart");
  if (backAfter) {
    await sleep(1500);
    await closeAndReopen("after a Chromium restart");
  }

  // Undo: the person removes the kept change (the bar's Remove).
  await client.call("mods.remove", { id: kept.id });
  await sleep(4000);
  shot("after-undo");
  const overlays = await client.call("ui.overlays");
  check("undo: nothing is drawn over the window", !overlays.length, JSON.stringify(overlays).slice(0, 200));
  const left = [];
  for (const t of (await targets(port)).filter((x) => x.type === "page")) {
    const p = await cdp(t.webSocketDebuggerUrl);
    try { if (await p.evaluate(`${ALL}.some((el) => el.tagName === "BUTTON" && /save.*tab|saved|tab lists?|reopen/i.test(el.innerText || el.getAttribute("aria-label") || ""))`)) left.push(t.url); } catch {} finally { p.close(); }
  }
  check("undo: no control left in any page", !left.length, left.join(", "));
  const features = await backendFeatures();
  const mine = parts.filter((p) => p.kind === "backend").map((p) => p.feature);
  check("undo: the feature is gone from the Morse Backend", features && !mine.some((f) => features.includes(f)), JSON.stringify(features));
  check("undo: its stored data is gone", !READS.some((u) => dataHas(u).length), JSON.stringify(READS.map((u) => dataHas(u))));
  log("service log tail:\n" + sh("tail", ["-n", "30", path.join(HOME, "logs", "service.log")]));
}

// A recorded run's steps for the fake `claude`: its file writes (relative to
// the session workspace) and its `morse` tool calls, in order. Screenshots are
// left out (slow, and they change nothing).
function replay(file, site) {
  const steps = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    let e; try { e = JSON.parse(line); } catch { continue; }
    if (e.type !== "assistant") continue;
    for (const b of e.message?.content || []) {
      if (b.type !== "tool_use") continue;
      const rel = (p) => String(p).replace(/^.*\/work\/[^/]+\//, "");
      if (b.name === "Write") steps.push({ write: { path: rel(b.input.file_path), content: b.input.content } });
      else if (b.name === "Edit") steps.push({ edit: { path: rel(b.input.file_path), old: b.input.old_string, new: b.input.new_string } });
      else if (b.name.startsWith("mcp__morse__") && !/__(screenshot)$/.test(b.name)) steps.push({ tool: b.name.slice("mcp__morse__".length), args: b.input });
    }
  }
  const bin = path.join(OUT, "fake-bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(path.join(bin, "claude"), `#!/bin/sh\nexec "${process.execPath}" "${path.join(ROOT, "tests/agent/fixtures/fake-claude.mjs")}" "$@"\n`, { mode: 0o755 });
  // The recorded run's site had another port: point what it wrote at this one.
  let json = JSON.stringify(steps);
  const ports = {};
  for (const m of json.matchAll(/http:\/\/127\.0\.0\.1:(\d+)/g)) ports[m[1]] = (ports[m[1]] || 0) + 1;
  const old = Object.entries(ports).sort((a, b) => b[1] - a[1])[0]?.[0];
  if (old) json = json.replaceAll(`http://127.0.0.1:${old}`, site).replaceAll(`127.0.0.1:${old}`, site.replace(/^http:\/\//, ""));
  writeFileSync(path.join(OUT, "replay.json"), json);
  env.PATH = `${bin}:${env.PATH}`;
  env.FAKE_CLAUDE_SCRIPT_FILE = path.join(OUT, "replay.json");
  log("replaying", steps.length, "steps of", file);
}

// The feature code the agent wrote, for review.
async function copyFeatureCode(sid) {
  const ws = path.join(HOME, "work", sid);
  const dest = path.join(OUT, "agent-workspace");
  await fs.cp(ws, dest, { recursive: true, filter: (s) => !s.includes(`${path.sep}.reference`) }).catch((e) => log("copy workspace", e.message));
  await fs.cp(path.join(HOME, "backend", "features"), path.join(OUT, "deployed-features"), { recursive: true }).catch(() => {});
  if (state.preview) writeFileSync(path.join(OUT, "mod-preview.json"), JSON.stringify(state.preview, null, 2));
}

let code = 1;
try {
  await main();
  code = results.length && results.every((r) => r.ok) ? 0 : 1;
} catch (e) {
  log("run failed:", e?.stack || e?.message || String(e));
} finally {
  state.results = results; state.minutes = +((Date.now() - t0) / 60000).toFixed(1); saveState();
  log("results", `${results.filter((r) => r.ok).length}/${results.length} passed`);
  for (const r of results) log(r.ok ? "  ok  " : "  FAIL", r.name);
  if (process.env.MORSE_E2E_HOLD) { log("holding; state in", path.join(OUT, "state.json")); await new Promise(() => {}); }
  for (const c of kids.reverse()) { try { c.kill("SIGTERM"); } catch {} }
  const p = chromiumPid(); if (p) { try { process.kill(p, "SIGTERM"); } catch {} }
  await sleep(1500);
  process.exit(code);
}
