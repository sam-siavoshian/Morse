#!/usr/bin/env node
// One feature, end to end, with the person's real Claude Code doing the work —
// on a NATIVE desktop app (a stripped GTK ELF binary), not a website or a
// browser. This is the path the e2e-real demo did not cover.
//
//   node demo/e2e-native/run.mjs calclog     galculator: "Keep a running log of
//                                            every calculation I do, and total them."
//
// What is real: a desktop session (Xvfb, D-Bus, the accessibility bus, a window
// manager), galculator started the way a person starts it, the Morse service
// (src/service), the desktop shell (app/) with its bar, the agent runner and
// Claude Code (signed in on this machine), the `morse` tools, the native (Frida)
// and ui adapters, and the Morse Backend. What is scripted: the request text,
// the person's answers to the bar's prompts (always "yes", through the same
// session.answer call the bar's buttons make), Keep (session.keep), and the
// checks afterwards, which drive galculator's buttons through the ui adapter and
// read the feature's own data / routes directly — never anything the agent says.
//
// The client part of a feature that needs a backend must be the NATIVE (Frida)
// part: an overlay (ui) part can draw buttons but cannot call morse.backend(),
// only a native-injected hook or a web page can. So this proves: REA understands
// a stripped binary, a native hook changes the running program AND reaches a
// feature on the Morse Backend through morse.backend(id), the feature keeps data
// in SQLite, and the kept mod re-attaches its hook when the app is restarted.
//
// Needs: Linux with Xvfb, dbus-launch, at-spi2-core, openbox, xcompmgr, xdotool,
// ImageMagick (docs/dev/testing.md); galculator (apt install galculator); Frida
// installed; app/ui built and app/node_modules installed; `claude` signed in.
// Costs a real Claude Code run.
//
// Env: MORSE_E2E_OUT   where logs and the Morse home go (default: OS temp dir)
//      MORSE_E2E_SHOTS where screenshots go (default docs/screenshots/v2)
//      MORSE_E2E_HOLD=1    leave everything running at the end, for a look around
//      MORSE_E2E_MAX_MIN   stop the agent after this many minutes (default 45)
//      MORSE_E2E_DISPLAY   use an existing X display instead of starting Xvfb
//      MORSE_E2E_DISPLAY_FROM  the first X display number to try (default 120)
//      MORSE_E2E_RUNNER    the agent: claude-code (default) or openai (Morse's own
//                          models; needs OPENAI_API_KEY or MORSE_MODELS_URL)
//      MORSE_E2E_MODEL     the model for that runner (e.g. gpt-6.2-sol)
//      MORSE_E2E_SHELL=0   no desktop shell: open the session over the service's
//                          socket (session.open + session.request), as the bar does
//      MORSE_E2E_REVERIFY=<an earlier run's out dir>   no agent: re-run the checks
//                          after Keep on that run's kept mod (restart, drive, read data)

import { spawn, execFileSync } from "node:child_process";
import { promises as fs, existsSync, mkdirSync, readdirSync, readFileSync, appendFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, "..", "..");
const FEATURE = process.argv[2] || "calclog";
const REQUESTS = {
  calclog: "Keep a running log of every calculation I do here, and total them.",
};
if (!REQUESTS[FEATURE]) { console.error("usage: node demo/e2e-native/run.mjs calclog"); process.exit(2); }
const APP = "galculator";
const APP_EXE = "/usr/bin/galculator";
const OUT = process.env.MORSE_E2E_REVERIFY || process.env.MORSE_E2E_OUT || path.join(os.tmpdir(), `morse-e2e-native-${FEATURE}-${Date.now().toString(36)}`);
const SHOTS = process.env.MORSE_E2E_SHOTS || path.join(ROOT, "docs", "screenshots", "v2");
const MAX_MIN = Number(process.env.MORSE_E2E_MAX_MIN) || 45;
const HOME = path.join(OUT, "home");
const RUNNER = process.env.MORSE_E2E_RUNNER || null;
const MODEL = process.env.MORSE_E2E_MODEL || null;
const SHELL = process.env.MORSE_E2E_SHELL !== "0";
mkdirSync(HOME, { recursive: true }); mkdirSync(SHOTS, { recursive: true });
// Morse's own models charge credits; a test run starts with enough of them.
if (RUNNER === "openai" && !existsSync(path.join(HOME, "credits.json"))) {
  writeFileSync(path.join(HOME, "credits.json"), JSON.stringify({ balance: 1e6, spent: 0, history: [] }), { mode: 0o600 });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const t0 = Date.now();
const stamp = () => `${((Date.now() - t0) / 1000).toFixed(0).padStart(5)}s`;
const LOG = path.join(OUT, process.env.MORSE_E2E_REVERIFY ? "reverify.log" : "run.log");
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
  let n = Number(process.env.MORSE_E2E_DISPLAY_FROM) || 120;
  while (existsSync(`/tmp/.X11-unix/X${n}`)) n++;
  env.DISPLAY = `:${n}`;
  // 3200x2000 at device scale 2: a 1600x1000 desktop, captured sharp.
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

// ---------------------------------------------------------------- galculator
const geomRe = /X=(-?\d+)\s+Y=(-?\d+)\s+WIDTH=(\d+)\s+HEIGHT=(\d+)/s;
function startApp() {
  const c = start(APP_EXE, [], { detached: true });
  return c.pid;
}
// galculator has several X windows (a tiny helper window among them); the MAIN
// window is the largest one, and it may belong to a slightly different pid than
// the one we spawned (it forks), so pick the biggest window by class and ask X
// for its geometry/pid.
function largestWindow(wids) {
  let best = null, bestArea = -1;
  for (const w of wids.filter(Boolean)) {
    const m = geomRe.exec(sh("xdotool", ["getwindowgeometry", "--shell", w]));
    const area = m ? +m[3] * +m[4] : 0;
    if (area > bestArea) { bestArea = area; best = w; }
  }
  return best;
}
const appWindowByClass = () => largestWindow(sh("xdotool", ["search", "--onlyvisible", "--class", APP]).trim().split(/\s+/));
function appPid() {
  const wid = appWindowByClass();
  if (wid) { const p = Number(sh("xdotool", ["getwindowpid", wid]).trim()); if (p) return p; }
  // Only an instance on THIS run's display: another run (or another person's
  // app) on another display is never picked, or killed at the end.
  for (const d of readdirSync("/proc").filter((n) => /^\d+$/.test(n))) {
    let cmd = "", environ = "";
    try { cmd = readFileSync(`/proc/${d}/cmdline`, "utf8"); environ = readFileSync(`/proc/${d}/environ`, "utf8"); } catch { continue; }
    if (!environ.split("\0").includes(`DISPLAY=${env.DISPLAY}`)) continue;
    if (cmd.replace(/\0/g, " ").includes(APP_EXE) || cmd.replace(/\0/g, " ").trim() === APP) return Number(d);
  }
  return null;
}
// The MAIN visible window of the app (the largest), preferring windows of `pid`.
const appWindow = (pid) => {
  const byPid = pid && largestWindow(sh("xdotool", ["search", "--onlyvisible", "--pid", String(pid)]).trim().split(/\s+/));
  return byPid || appWindowByClass();
};

// ---------------------------------------------------------------- the feature's data (checks)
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
async function backendBase() {
  try {
    const m = JSON.parse(readFileSync(path.join(HOME, "backend", "manager.json"), "utf8"));
    const tok = readFileSync(path.join(HOME, "backend", "token"), "utf8").trim();
    return { url: m.url, tok };
  } catch { return null; }
}
async function backendFeatures() {
  const b = await backendBase();
  if (!b) return null;
  try {
    const r = await fetch(`${b.url}/features`, { headers: { authorization: `Bearer ${b.tok}` } });
    const j = await r.json();
    return (Array.isArray(j) ? j : j.features || []).map((f) => f.id || f);
  } catch { return null; }
}
// Call a route of the deployed feature, the same way the person's client part would.
async function backendCall(feature, routePath, { method = "GET", body } = {}) {
  const b = await backendBase();
  if (!b) return null;
  const init = { method, headers: { authorization: `Bearer ${b.tok}` } };
  if (body != null) { init.headers["content-type"] = "application/json"; init.body = JSON.stringify(body); }
  try {
    const r = await fetch(`${b.url}/f/${feature}/${routePath.replace(/^\//, "")}`, init);
    const text = await r.text();
    let parsed; try { parsed = JSON.parse(text); } catch { parsed = text; }
    return { status: r.status, body: parsed };
  } catch (e) { return { error: e.message }; }
}

// ---------------------------------------------------------------- driving galculator (checks)
let uimod, targetsmod;
async function uiFor(pid) {
  uimod ||= await import(path.join(ROOT, "src/adapters/ui/index.js"));
  targetsmod ||= await import(path.join(ROOT, "src/targets/index.js"));
  const target = targetsmod.fromPid(pid);
  return { target, session: await uimod.attach(target) };
}
const aliveP = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
function windowGeom(wid) {
  const m = wid && geomRe.exec(sh("xdotool", ["getwindowgeometry", "--shell", wid]));
  return m ? { x: +m[1], y: +m[2], w: +m[3], h: +m[4] } : null;
}
// Button centres, as OFFSETS from the window origin, read once from a clean
// galculator through the accessibility tree while it is reachable. We drive by
// MOUSE CLICK afterwards (xdotool), which triggers galculator's real GTK button
// handler — the same code path the native hook watches — and needs no a11y bus,
// so a modded galculator whose a11y registration was disturbed by Frida's attach
// can still be driven and its hook still fires.
// Default button map: galculator's layout is fixed, so we ship the offsets
// (captured once from the accessibility tree) and reuse them. captureButtons()
// refreshes them live when the a11y bus cooperates, but driving never depends on
// it — mouse clicks at these offsets are all that is needed.
let buttonOffsets = (() => {
  try { return JSON.parse(readFileSync(path.join(HERE, "galculator-buttons.json"), "utf8")).buttons || null; }
  catch { return null; }
})();
async function captureButtons(pid) {
  const wid = appWindow(pid); const g = windowGeom(wid);
  if (!g) return false;
  const want = ["C", "AC", "0", "1", "2", "3", "4", "5", "6", "7", "8", "9", ".", "+", "-", "*", "/", "="];
  let session;
  try { ({ session } = await uiFor(pid)); } catch { return false; }
  try {
    const offsets = {};
    for (const k of want) {
      const m = (await session.inspect({ what: "find", text: k, role: "toggle button" }).catch(() => ({}))).matches?.find((x) => x.name === k);
      if (m?.bounds) offsets[k] = { dx: Math.round(m.bounds.x + m.bounds.width / 2 - g.x), dy: Math.round(m.bounds.y + m.bounds.height / 2 - g.y) };
    }
    if (Object.keys(offsets).length < 10) return false;
    buttonOffsets = offsets;
    log("captured", Object.keys(offsets).length, "button positions from the clean app");
    return true;
  } finally { await session.detach().catch(() => {}); }
}
// Try to read the display through the a11y tree (best effort — may be unavailable
// on a modded instance). The authoritative check is the feature's stored data.
async function readDisplay(pid) {
  try {
    const { session } = await uiFor(pid);
    try {
      const ms = (await session.inspect({ what: "find", text: "", role: "text" }).catch(() => ({}))).matches || [];
      const v = ms.map((m) => m.value).find((x) => x != null && x !== "");
      return v == null ? null : String(v).trim();
    } finally { await session.detach().catch(() => {}); }
  } catch { return null; }
}
// Drive a calculation by clicking galculator's buttons with the mouse.
async function calc(pid, keys) {
  if (!buttonOffsets) return { display: null, died: !aliveP(pid), err: "no button map" };
  const wid = appWindow(pid); const g = windowGeom(wid);
  if (!g) return { display: null, died: !aliveP(pid), err: "no window" };
  sh("xdotool", ["windowactivate", "--sync", wid]);
  for (const k of keys) {
    if (!aliveP(pid)) return { display: null, died: true };
    const o = buttonOffsets[k]; if (!o) { log("no position for key", k); continue; }
    sh("xdotool", ["mousemove", "--sync", String(g.x + o.dx), String(g.y + o.dy)]);
    sh("xdotool", ["click", "1"]);
    await sleep(320);
  }
  await sleep(700);
  return { display: await readDisplay(pid), died: !aliveP(pid) };
}
// Kill galculators belonging to THIS run's display only (single-instance
// hygiene: a lingering one makes the window→pid lookup pick the wrong process).
// Scoped by display so a co-tenant's apps on another display are never touched.
function killAllApps() {
  const pids = new Set();
  for (const wid of sh("xdotool", ["search", "--class", APP]).trim().split(/\s+/).filter(Boolean)) {
    const p = Number(sh("xdotool", ["getwindowpid", wid]).trim());
    if (p) pids.add(p);
  }
  const main = appPid(); if (main) pids.add(main);
  for (const p of pids) { try { process.kill(p, "SIGTERM"); } catch {} }
}
// Start galculator fresh and wait for its window; give the watcher time to
// re-apply the saved mod (re-attaching Frida briefly stops the process).
// Morse's watcher treats an app that closes within 20 s of a kept mod being
// applied as a crash caused by the mod, and after two of those it stops
// applying it (src/service/watcher.js, src/mods/safe-start.js). A person
// doesn't close the app that fast; the harness mustn't either, or it switches
// the mod off itself and then reports that the hook stopped logging.
let appliedAt = 0;
const markApplied = () => { appliedAt = Date.now(); };
// The watcher says when it applied a kept mod to a (re)started app.
function listenMods(client) {
  client.on((method, params) => { if (method === "mods.changed" && params?.type === "mod.applied") { markApplied(); log("watcher applied", params.modId, "to pid", params.pid ?? "?"); } });
}
async function restartApp() {
  const wait = appliedAt + 25_000 - Date.now();
  if (wait > 0) await sleep(wait);
  killAllApps();
  await until(`${APP} to close`, () => !appPid(), 15000).catch(() => {});
  startApp();
  const pid = await until(APP, () => appPid());
  await until(`${APP}'s window`, () => appWindow(pid), 30000);
  // Let the watcher notice the new process and finish re-attaching Frida.
  const since = Date.now();
  await until("the watcher to re-apply the kept mod", () => appliedAt >= since, 40000).catch(() => log("the watcher didn't say it re-applied the mod"));
  await sleep(1500);
  log("restartApp", APP, "pid", pid);
  return pid;
}

// ---------------------------------------------------------------- screenshots
function shot(name, { pid = appPid() } = {}) {
  const file = path.join(SHOTS, `e2e-native-${FEATURE}-${name}.png`);
  const wid = pid && appWindow(pid);
  const g = wid && /X=(-?\d+)\s+Y=(-?\d+)\s+WIDTH=(\d+)\s+HEIGHT=(\d+)/s.exec(sh("xdotool", ["getwindowgeometry", "--shell", wid]));
  // The bar is anchored to (and overflows) the small app window; grab a generous
  // region that holds the whole bar and the calculator, from the screen corner.
  const x = g ? Math.max(0, +g[1] - 480) : 0, y = g ? Math.max(0, +g[2] - 60) : 0;
  const crop = g ? ["-crop", `${1360}x${860}+${x}+${y}`, "+repage"] : [];
  sh("import", ["-silent", "-window", "root", ...crop, file]);
  log("screenshot", path.relative(ROOT, file));
}
function shotFull(name) {
  const file = path.join(SHOTS, `e2e-native-${FEATURE}-${name}.png`);
  sh("import", ["-silent", "-window", "root", file]);
  log("screenshot", path.relative(ROOT, file));
}

// ---------------------------------------------------------------- the run
const { createClient, ping } = await import(path.join(ROOT, "src/service/client.js"));
const SOCK = path.join(HOME, "service.sock");
const state = { out: OUT, home: HOME, feature: FEATURE, app: APP };
const saveState = () => writeFileSync(path.join(OUT, process.env.MORSE_E2E_REVERIFY ? "reverify-state.json" : "state.json"), JSON.stringify(state, null, 2));

async function reverify() {
  log("re-verifying the kept mod in", HOME);
  await desktop();
  start(process.execPath, [path.join(ROOT, "src/service/index.js")], { out: path.join(OUT, "reverify-service.out") });
  await until("the Morse service", async () => (await ping({ socketPath: SOCK })).up);
  const client = createClient({ socketPath: SOCK });
  await client.open();
  await client.call("subscribe");
  listenMods(client);
  // With the desktop shell, the kept mod's ui overlay part is drawn too (for screenshots).
  if (SHELL && existsSync(path.join(ROOT, "app", "node_modules", ".bin", "electron"))) {
    start(path.join(ROOT, "app", "node_modules", ".bin", "electron"), [...(process.getuid?.() === 0 ? ["--no-sandbox"] : []), "--force-device-scale-factor=2", path.join(ROOT, "app")], { out: path.join(OUT, "reverify-shell.out") });
    await until("the shell's shortcut", () => (existsSync(path.join(OUT, "reverify-shell.out")) && /shortcut .* registered/.test(readFileSync(path.join(OUT, "reverify-shell.out"), "utf8"))) || null, 40000).catch(() => log("the shell didn't start"));
  }
  const kept = (await client.call("mods.list")).filter((m) => m.active !== false);
  const feature = kept.flatMap((m) => m.parts || []).find((p) => p.kind === "backend")?.feature;
  check("a kept mod with a backend part is there", kept.length && feature, JSON.stringify(kept.map((m) => m.id)));
  if (!kept.length || !feature) return;
  // An earlier check may have tripped the watcher's crash guard by closing the
  // app too soon (see restartApp): turning the mod on again clears it, as the
  // person's toggle in the bar does.
  for (const m of kept) await client.call("mods.toggle", { id: m.id, active: true });
  startApp();
  await until(APP, () => appPid());
  await until("the watcher to apply the kept mod", () => appliedAt > 0, 40000).catch(() => log("the watcher didn't say it applied the mod"));
  await afterKeep({ feature });
}

async function main() {
  if (process.env.MORSE_E2E_REVERIFY) return reverify();
  log("out", OUT);
  await desktop();
  state.display = env.DISPLAY; state.dbus = env.DBUS_SESSION_BUS_ADDRESS;

  // Morse: the service, then the desktop shell (it would start the service itself).
  start(process.execPath, [path.join(ROOT, "src/service/index.js")], { out: path.join(OUT, "service.out") });
  await until("the Morse service", async () => (await ping({ socketPath: SOCK })).up);
  const client = createClient({ socketPath: SOCK });
  await client.open();
  await client.call("subscribe");
  listenMods(client);
  // The Morse Backend as a Node child process (no Docker), like the e2e-real demo.
  await client.call("settings.set", { backendMode: "node" }).catch((e) => log("settings.set", e.message));
  if (RUNNER) await client.call("settings.set", { agent: RUNNER, ...(MODEL && { model: MODEL }) }).catch((e) => log("settings.set", e.message));
  const doc = await client.call("doctor").catch(() => null);
  log("doctor", (doc?.rows || doc || []).map?.((r) => `${r.label}:${r.ok ? "ok" : "no"}`).join(" ") || doc);

  // galculator, as the person starts it.
  startApp();
  const pid0 = await until(APP, () => appPid());
  await until(`${APP}'s window`, () => appWindow(pid0), 30000);
  state.appPid = pid0; saveState();
  await sleep(2500);
  // Try to learn where galculator's buttons are now (a freshly-provisioned a11y
  // bus can be slow to register the app; verify() captures again later if this
  // misses). Later we drive by clicking those positions with the mouse, which
  // works even when a modded instance's a11y registration was disturbed by Frida.
  await until("galculator's buttons", () => captureButtons(pid0), 20000).catch(() => log("button capture deferred to verify()"));

  if (SHELL) {
    start(path.join(ROOT, "app", "node_modules", ".bin", "electron"), [...(process.getuid?.() === 0 ? ["--no-sandbox"] : []), "--force-device-scale-factor=2", path.join(ROOT, "app")], { out: path.join(OUT, "shell.out") });
    await until("the shell's shortcut", () => (existsSync(path.join(OUT, "shell.out")) && /shortcut .* registered/.test(readFileSync(path.join(OUT, "shell.out"), "utf8"))) || null, 40000);
  }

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

  // ---- the person presses the shortcut over galculator and types the request.
  const wid = appWindow(pid0);
  let typed = false;
  if (SHELL) {
    sh("xdotool", ["windowactivate", "--sync", wid]);
    await sleep(500);
    sh("xdotool", ["key", "--clearmodifiers", "ctrl+shift+space"]);
    await until("the bar's session", async () => (await client.call("session.list")).length > 0, 20000);
    sid = (await client.call("session.list"))[0].id;
    state.sessionId = sid; saveState();
    await sleep(1500);
    shot("bar-open");
    sh("xdotool", ["type", "--delay", "12", REQUESTS[FEATURE]]);
    await sleep(400);
    shot("bar-typed");
    sh("xdotool", ["key", "Return"]);
    typed = await next((e) => e.type === "progress", 8000).then(() => true, () => false);
  } else {
    // What the bar does when the shortcut is pressed over the app.
    sid = (await client.call("session.open", { pid: pid0 })).sessionId;
    state.sessionId = sid; saveState();
  }
  if (!typed) {
    log("the bar didn't take the typed request; sending it the way the bar does (session.request)");
    await client.call("session.request", { sessionId: sid, text: REQUESTS[FEATURE] });
  }

  // ---- the agent works; the person answers what the bar asks.
  const runStart = Date.now();
  let workingShot = false;
  const answered = new Set();
  // When the agent asks the person to perform a calculation (so it can watch how
  // results reach its hooks), a real person would actually do one. The harness
  // does too: it drives a fresh sample calc on galculator through the ui adapter,
  // then answers. Each call uses a different sum so the agent sees distinct results.
  const sampleCalcs = [["C", "7", "+", "6", "="], ["C", "8", "+", "9", "="], ["C", "2", "3", "+", "4", "="], ["C", "1", "+", "1", "="]];
  let calcIdx = 0;
  async function doAskedCalc() {
    const pid = appPid();
    const keys = sampleCalcs[calcIdx++ % sampleCalcs.length];
    log("person", "does a calculation in galculator as asked:", keys.join(" "));
    if (!pid) { log("no galculator window to drive"); return; }
    const r = await calc(pid, keys);
    log("calc result", JSON.stringify(r));
  }
  const finished = new Promise((resolve) => {
    waiters.add(async function on(ev) {
      if (ev.type === "tool" && !workingShot && Date.now() - runStart > 40_000) { workingShot = true; shot("bar-working"); }
      if (ev.type === "permission" && !answered.has(ev.id)) {
        answered.add(ev.id);
        await sleep(700); shot(`bar-permission-${ev.permission?.kind || "ask"}`);
        await sleep(900);
        log("person", "allows", ev.permission?.kind);
        await client.call("session.answer", { sessionId: sid, id: ev.id, grant: true }).catch((e) => log("answer", e.message));
      }
      if (ev.type === "question" && !answered.has(ev.id)) {
        answered.add(ev.id);
        await sleep(700); shot("bar-question");
        // If the agent asks the person to perform a calculation themselves, do one.
        const q = String(ev.question || "");
        const asksYouToCalc = /\b(you|please)\b/i.test(q) && /(calculat|press|button|comput|do (a|one|another|the)|=|type)/i.test(q) && !/may i|can i|let me|should i/i.test(q);
        // A person asked to reopen the app (after it closed or crashed) reopens it.
        const asksToReopen = /\b(re-?open|re-?start|re-?launch|open .* again|start .* again)\b/i.test(q) || !appPid();
        if (asksToReopen && !appPid()) { log("person", "reopens", APP, "as asked"); startApp(); await until(APP, () => appPid(), 20000).catch(() => {}); await sleep(2500); }
        else if (asksYouToCalc) await doAskedCalc();
        const answer = ev.choices?.[0] || "Done.";
        await sleep(900);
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
  const backendParts = preview.parts.filter((p) => p.kind === "backend").map((p) => p.feature);
  const nativeParts = preview.parts.filter((p) => p.kind === "native");
  check("the preview has a Morse Backend part", backendParts.length, JSON.stringify(preview.parts.map((p) => p.kind)));
  check("the client part is a native (Frida) part — the only app-side code that can reach the backend on a native app", nativeParts.length, JSON.stringify(preview.parts.map((p) => p.kind)));

  await verify({ client, sid, pid0, feature: backendParts[0] });
}

// Per table of the feature's own data, how many rows hold the result `want`: a
// field equal to it ("42", 42) or text with it as a whole number ("12 + 30 = 42").
// A calculation is logged when some table gains such a row. (Counting across
// tables, as this did before, missed real logs: a running-total row that held
// "42" became "84" as the next 42 arrived, so the sum stayed the same.) The
// server.sqlite push-event log is left out so a kept push doesn't count twice.
function rowsHolding(want) {
  const exact = new RegExp(`(^|[^0-9.])${want.replace(/\./g, "\\.")}([^0-9.]|$)`);
  const holds = (row) => Object.values(row).some((v) => (typeof v === "number" ? String(v) === want : typeof v === "string" && (v.trim() === want || exact.test(v))));
  const out = {};
  for (const [k, rows] of Object.entries(featureData())) if (!k.startsWith("server.sqlite:")) out[k] = rows.filter(holds).length;
  return out;
}
const gained = (before, after) => Object.entries(after).some(([k, n]) => n > (before[k] || 0));

// Drive one calculation by clicking galculator's buttons, retrying (restarting
// galculator so the watcher re-applies a clean hook) until the result reaches the
// feature's own data. The stored row is the authoritative signal — the display
// read is best effort. A person sees the log a few seconds later at most, so the
// row may take up to 8 s. Returns { pid, display, logged }.
async function driveCalc(pid, keys, want, label) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    if (!aliveP(pid)) pid = await restartApp();
    const before = rowsHolding(want);
    const r = await calc(pid, keys);
    const ok = await until("the row", () => gained(before, rowsHolding(want)), 8000, 500).catch(() => false);
    if (ok) return { pid, display: r.display, logged: true, attempt };
    log(`${label}: attempt ${attempt} display=${JSON.stringify(r.display)} not logged${r.died ? " (app died)" : ""}; retrying`);
    pid = await restartApp();
  }
  return { pid, display: null, logged: false };
}

async function verify({ client, sid, pid0, feature }) {
  // Make sure we know where galculator's buttons are. The agent has just been
  // reading/using this instance's accessibility tree, so it is warm now even if
  // the cold bus missed it at startup. These offsets drive every click below.
  if (!buttonOffsets) await until("galculator's buttons", () => captureButtons(pid0), 60000).catch(() => log("still could not capture button positions"));
  check("the harness can locate galculator's buttons (to drive it independently)", !!buttonOffsets, buttonOffsets ? `${Object.keys(buttonOffsets).length} keys` : "none");

  // Best-effort: drive the live PREVIEW once (it may be fragile after the agent's
  // own probing — that is a finding, not the authoritative check below).
  const pre = await calc(pid0, ["C", "1", "2", "+", "3", "0", "="]);
  log("pre-keep preview drive 12+30:", JSON.stringify(pre));
  shot("app-calc");

  // Keep it, so the mod is saved and re-applies when galculator restarts.
  const kept = await client.call("session.keep", { sessionId: sid });
  markApplied(); // the watcher takes the kept mod over on the running app
  log("kept", kept.id, kept.title);
  await sleep(1500);
  shot("bar-kept");
  sh("xdotool", ["key", "--clearmodifiers", "ctrl+shift+space"]);
  await sleep(2500);
  check("kept: the mod is saved and active", (await client.call("mods.list")).some((m) => m.id === kept.id && m.active !== false));
  const feats = await backendFeatures();
  check("kept: the feature is live on the Morse Backend", feats && feature && feats.includes(feature), JSON.stringify(feats));

  await afterKeep({ feature });
}

// The authoritative end-to-end check, on a kept mod. Also run on its own over
// an earlier run's Morse home (MORSE_E2E_REVERIFY=<out dir>), to re-check a run
// with the same checks without another agent run.
async function afterKeep({ feature }) {
  // The authoritative end-to-end check: restart galculator the way the person
  // would (the watcher re-applies the saved mod and re-attaches the native hook),
  // then drive real calculations ourselves by clicking its buttons and confirm
  // each result reaches the feature's own SQLite — native hook → morse.backend(id)
  // → data. The stored row is proof the hook ran inside the restarted app.
  let pid = await restartApp();
  state.appPid2 = pid; saveState();

  let r = await driveCalc(pid, ["C", "1", "2", "+", "3", "0", "="], "42", "12+30=42"); pid = r.pid;
  shot("app-after-restart");
  shotFull("full-after-restart");
  check("after a restart, clicking 12 + 30 = in galculator stores the result 42 in the feature (native hook → morse.backend → data)", r.logged, `display ${JSON.stringify(r.display)}, logged ${r.logged}${r.attempt ? ` (attempt ${r.attempt})` : ""}`);

  r = await driveCalc(pid, ["C", "5", "+", "5", "="], "10", "5+5=10"); pid = r.pid;
  check("a second calculation 5 + 5 = 10 is driven and stored too", r.logged, `display ${JSON.stringify(r.display)}, logged ${r.logged}${r.attempt ? ` (attempt ${r.attempt})` : ""}`);
  await sleep(800);

  state.dataAfterCalc = featureData(); saveState();
  log("feature data:", JSON.stringify(featureData()).slice(0, 1000));

  // Exercise the feature's own routes (its log/total), the same way the client would.
  if (feature) {
    for (const p of ["history", "log", "list", "calculations", "entries", "total", "sum", "stats", "summary"]) {
      const rr = await backendCall(feature, p);
      if (rr && rr.status === 200) { log(`feature route GET /${p}:`, JSON.stringify(rr.body).slice(0, 400)); state.routes = { ...(state.routes || {}), [p]: rr.body }; saveState(); }
    }
  }

  log("service log tail:\n" + sh("tail", ["-n", "40", path.join(HOME, "logs", "service.log")]));
  log("backend log tail:\n" + sh("tail", ["-n", "20", path.join(HOME, "backend", "logs", "server.log")]));
}

// The feature code the agent wrote, for review and for demo/e2e-native/<feature>/.
async function copyFeatureCode(sid) {
  const ws = path.join(HOME, "work", sid);
  // The agent's whole conversation (tool calls and results) for Morse's own
  // runner; kept beside the workspace, out of the agent's reach.
  await fs.cp(`${ws}.agent.json`, path.join(OUT, "transcript.json")).catch(() => {});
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
  check("the run reached its end", false, e?.message || String(e));
  log("run failed:", e?.stack || e?.message || String(e));
} finally {
  state.results = results; state.minutes = +((Date.now() - t0) / 60000).toFixed(1); saveState();
  log("results", `${results.filter((r) => r.ok).length}/${results.length} passed`);
  for (const r of results) log(r.ok ? "  ok  " : "  FAIL", r.name);
  if (process.env.MORSE_E2E_HOLD) { log("holding; state in", path.join(OUT, "state.json")); await new Promise(() => {}); }
  for (const c of kids.reverse()) { try { c.kill("SIGTERM"); } catch {} }
  const p = appPid(); if (p) { try { process.kill(p, "SIGTERM"); } catch {} }
  await sleep(1500);
  process.exit(code);
}
