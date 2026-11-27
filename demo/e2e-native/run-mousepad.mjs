#!/usr/bin/env node
// A second native app for the native end-to-end check, so the fixes made on
// galculator are not tuned to one binary: Mousepad, the Xfce text editor (GTK3;
// its code lives in a shared library, libmousepad.so, not in the 14 KB
// executable). The feature: "Keep a log of every file I save here, with the
// time, so I can see how often I save each one."
//
//   node demo/e2e-native/run-mousepad.mjs
//
// The same setup as run.mjs (Xvfb desktop with the accessibility bus, the Morse
// service, Morse's own runner or Claude Code, the Morse Backend in Node mode),
// without the desktop shell: the session is opened over the service socket as
// the bar does. When the agent asks the person to save, the harness does what a
// person would: types a word and presses Ctrl+S. Afterwards it keeps the mod,
// restarts Mousepad on the same file, saves twice with Ctrl+S, and checks that
// the feature's own SQLite holds rows naming the file — never anything the agent
// said.
//
// Needs what run.mjs needs, and mousepad (apt install mousepad).
// Env: the MORSE_E2E_* variables of run.mjs (OUT, DISPLAY_FROM, RUNNER, MODEL,
// MAX_MIN, HOLD).

import { spawn, execFileSync } from "node:child_process";
import { promises as fs, existsSync, mkdirSync, readdirSync, readFileSync, appendFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, "..", "..");
const REQUEST = "Keep a log of every file I save here, with the time, so I can see how often I save each one.";
const APP = "mousepad";
const APP_EXE = "/usr/bin/mousepad";
const OUT = process.env.MORSE_E2E_OUT || path.join(os.tmpdir(), `morse-e2e-mousepad-${Date.now().toString(36)}`);
const MAX_MIN = Number(process.env.MORSE_E2E_MAX_MIN) || 30;
const RUNNER = process.env.MORSE_E2E_RUNNER || null;
const MODEL = process.env.MORSE_E2E_MODEL || null;
const HOME = path.join(OUT, "home");
const DOCS = path.join(OUT, "docs");
const FILE = path.join(DOCS, "chapter-one.txt");
mkdirSync(HOME, { recursive: true }); mkdirSync(DOCS, { recursive: true });
writeFileSync(FILE, "It was a bright cold day in April.\n");
if (RUNNER === "openai") writeFileSync(path.join(HOME, "credits.json"), JSON.stringify({ balance: 1e6, spent: 0, history: [] }), { mode: 0o600 });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const t0 = Date.now();
const LOG = path.join(OUT, "run.log");
const log = (...a) => { const line = `${((Date.now() - t0) / 1000).toFixed(0).padStart(5)}s ${a.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" ")}`; console.log(line); appendFileSync(LOG, line + "\n"); };
const results = [];
const check = (name, ok, detail = "") => { results.push({ name, ok: !!ok, detail }); log(ok ? "PASS" : "FAIL", name, detail); return !!ok; };
const kids = [];
const env = { ...process.env, MORSE_HOME: HOME };
// Mousepad keeps settings and session state through GSettings and XDG folders:
// give it its own, so no earlier session's restore dialog appears.
const appEnv = () => ({ ...env, GSETTINGS_BACKEND: "memory", XDG_CONFIG_HOME: path.join(OUT, "xdg", "config"), XDG_DATA_HOME: path.join(OUT, "xdg", "data"), XDG_CACHE_HOME: path.join(OUT, "xdg", "cache") });
const start = (file, args, { out, ...opts } = {}) => {
  const c = spawn(file, args, { env, stdio: ["ignore", out ? "pipe" : "ignore", out ? "pipe" : "ignore"], ...opts });
  if (out) { c.stdout.on("data", (d) => appendFileSync(out, d)); c.stderr.on("data", (d) => appendFileSync(out, d)); }
  c.on("error", (e) => log("spawn", file, e.message));
  kids.push(c);
  return c;
};
const sh = (file, args) => { try { return execFileSync(file, args, { env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 20000 }); } catch { return ""; } };
async function until(what, fn, ms = 30000, every = 250) {
  const end = Date.now() + ms;
  for (;;) { let v = null; try { v = await fn(); } catch {} if (v) return v; if (Date.now() > end) throw new Error(`timed out waiting for ${what}`); await sleep(every); }
}

async function desktop() {
  let n = Number(process.env.MORSE_E2E_DISPLAY_FROM) || 120;
  while (existsSync(`/tmp/.X11-unix/X${n}`)) n++;
  env.DISPLAY = `:${n}`;
  start("Xvfb", [env.DISPLAY, "-screen", "0", "1600x1000x24", "-nolisten", "tcp"]);
  await until("the X server", () => sh("xdpyinfo", ["-display", env.DISPLAY]).includes("dimensions"));
  const bus = sh("dbus-launch", ["--sh-syntax"]);
  env.DBUS_SESSION_BUS_ADDRESS = /DBUS_SESSION_BUS_ADDRESS='([^']+)'/.exec(bus)?.[1];
  const busPid = Number(/DBUS_SESSION_BUS_PID=(\d+)/.exec(bus)?.[1]);
  if (busPid) kids.push({ kill: () => { try { process.kill(busPid); } catch {} } });
  start("/usr/libexec/at-spi-bus-launcher", ["--launch-immediately"]);
  await until("accessibility on", () => sh("dbus-send", ["--session", "--dest=org.a11y.Bus", "--print-reply", "/org/a11y/bus",
    "org.freedesktop.DBus.Properties.Set", "string:org.a11y.Status", "string:IsEnabled", "variant:boolean:true"]).includes("method return") || null, 10000);
  start("openbox", []);
  log("desktop", env.DISPLAY);
}

// Only Mousepad processes on this run's display.
function appPid() {
  for (const d of readdirSync("/proc").filter((x) => /^\d+$/.test(x))) {
    let cmd = "", environ = "";
    try { cmd = readFileSync(`/proc/${d}/cmdline`, "utf8"); environ = readFileSync(`/proc/${d}/environ`, "utf8"); } catch { continue; }
    if (environ.split("\0").includes(`DISPLAY=${env.DISPLAY}`) && cmd.split("\0")[0].endsWith(APP)) return Number(d);
  }
  return null;
}
const appWindow = () => sh("xdotool", ["search", "--onlyvisible", "--class", APP]).trim().split(/\s+/).filter(Boolean).pop() || null;
function startApp() { start(APP_EXE, [FILE], { env: appEnv(), detached: true }); }
// The watcher treats an app closed within 20 s of a kept mod being applied as a
// crash the mod caused (twice, and it stops applying it): never close it that
// soon, and wait for the watcher to say it re-applied the mod. See run.mjs.
let appliedAt = 0;
async function restartApp() {
  const wait = appliedAt + 25_000 - Date.now();
  if (wait > 0) await sleep(wait);
  const p = appPid(); if (p) { try { process.kill(p, "SIGTERM"); } catch {} }
  await until("mousepad to close", () => !appPid(), 15000).catch(() => {});
  const since = Date.now();
  startApp();
  const pid = await until(APP, () => appPid());
  await until("its window", () => appWindow(), 30000);
  await until("the watcher to re-apply the kept mod", () => appliedAt >= since, 40000).catch(() => log("the watcher didn't say it re-applied the mod"));
  await sleep(1500);
  log("restartApp pid", pid);
  return pid;
}
// What a person does to save: type a little at the end of the text, then Ctrl+S.
let edits = 0;
async function personSaves() {
  const w = appWindow(); if (!w) return false;
  sh("xdotool", ["windowactivate", "--sync", w]);
  await sleep(300);
  sh("xdotool", ["key", "--clearmodifiers", "ctrl+End"]);
  sh("xdotool", ["type", "--delay", "20", ` More words ${++edits}.`]);
  await sleep(300);
  sh("xdotool", ["key", "--clearmodifiers", "ctrl+s"]);
  await sleep(1500);
  return true;
}

// What the feature keeps about the file: every row that names it, by table. A
// save is recorded when this changes (a new row, or a row's count or time
// updated), so a log table and a per-file counter both count.
const snapshot = (needle) => JSON.stringify(Object.entries(featureRows(needle).all).map(([k, rows]) => [k, rows.filter((r) => JSON.stringify(r).includes(needle))]));
function featureRows(needle) {
  const dir = path.join(HOME, "backend", "data", "db");
  let n = 0; const all = {};
  for (const f of existsSync(dir) ? readdirSync(dir).filter((x) => x.endsWith(".sqlite")) : []) {
    const d = new DatabaseSync(path.join(dir, f), { readOnly: true });
    try {
      for (const { name } of d.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_morse%'").all()) {
        const rows = d.prepare(`SELECT * FROM "${name}"`).all();
        all[`${f}:${name}`] = rows;
        for (const r of rows) if (JSON.stringify(r).includes(needle)) n++;
      }
    } finally { d.close(); }
  }
  return { n, all };
}

const { createClient, ping } = await import(path.join(ROOT, "src/service/client.js"));
const SOCK = path.join(HOME, "service.sock");
const state = { out: OUT, feature: "savelog", app: APP };
const saveState = () => writeFileSync(path.join(OUT, "state.json"), JSON.stringify(state, null, 2));

async function main() {
  log("out", OUT);
  await desktop();
  start(process.execPath, [path.join(ROOT, "src/service/index.js")], { out: path.join(OUT, "service.out") });
  await until("the Morse service", async () => (await ping({ socketPath: SOCK })).up);
  const client = createClient({ socketPath: SOCK });
  await client.open();
  await client.call("subscribe");
  await client.call("settings.set", { backendMode: "node", ...(RUNNER && { agent: RUNNER }), ...(MODEL && { model: MODEL }) });

  startApp();
  const pid0 = await until(APP, () => appPid());
  await until("its window", () => appWindow(), 30000);
  await sleep(2500);

  const events = [];
  let sid = null;
  const waiters = new Set();
  client.on((method, params) => {
    if (method === "mods.changed" && params?.type === "mod.applied") { appliedAt = Date.now(); log("watcher applied", params.modId); }
    if (method !== "session.event" || params.sessionId !== sid) return;
    const ev = params.event;
    events.push(ev);
    appendFileSync(path.join(OUT, "events.jsonl"), JSON.stringify({ t: Date.now() - t0, ...ev }) + "\n");
    log("event", ev.type, ev.type === "tool" ? `${ev.name} — ${ev.label}` : ev.type === "progress" ? ev.line : JSON.stringify(ev).slice(0, 300));
    for (const w of waiters) w(ev);
  });
  sid = (await client.call("session.open", { pid: pid0 })).sessionId;
  state.sessionId = sid; saveState();
  await client.call("session.request", { sessionId: sid, text: REQUEST });

  const answered = new Set();
  const finished = new Promise((resolve) => {
    waiters.add(async function on(ev) {
      if (ev.type === "permission" && !answered.has(ev.id)) { answered.add(ev.id); await client.call("session.answer", { sessionId: sid, id: ev.id, grant: true }).catch(() => {}); }
      if (ev.type === "question" && !answered.has(ev.id)) {
        answered.add(ev.id);
        const q = String(ev.question || "");
        if (!appPid() || /\b(re-?open|re-?start|re-?launch)\b/i.test(q)) { if (!appPid()) { log("person reopens", APP); startApp(); await until(APP, () => appPid(), 20000).catch(() => {}); await sleep(2500); } }
        else if (/\bsave\b|ctrl\+s|\bpress\b|\btype\b/i.test(q)) { log("person saves, as asked"); await personSaves(); }
        const answer = ev.choices?.[0] || "Done.";
        log("person answers", answer);
        await client.call("session.answer", { sessionId: sid, id: ev.id, answer }).catch(() => {});
      }
      if (ev.type === "done" || ev.type === "error" || ev.type === "cancelled") { waiters.delete(on); resolve(ev); }
    });
  });
  const end = await Promise.race([finished, sleep(MAX_MIN * 60_000).then(() => ({ type: "timeout" }))]);
  if (end.type === "timeout") await client.call("session.cancel", { sessionId: sid }).catch(() => {});
  state.end = end; saveState();
  const ws = path.join(HOME, "work", sid);
  await fs.cp(`${ws}.agent.json`, path.join(OUT, "transcript.json")).catch(() => {});
  await fs.cp(ws, path.join(OUT, "agent-workspace"), { recursive: true, filter: (s) => !s.includes(".reference") }).catch(() => {});
  const preview = [...events].reverse().find((e) => e.type === "preview")?.mod || null;
  if (preview) writeFileSync(path.join(OUT, "mod-preview.json"), JSON.stringify(preview, null, 2));
  check("the agent finished with a live preview", end.type === "done" && preview, end.summary || end.message || "");
  if (!preview) return;
  check("the preview has a backend part and a native part", preview.parts.some((p) => p.kind === "backend") && preview.parts.some((p) => p.kind === "native"), JSON.stringify(preview.parts.map((p) => p.kind)));

  const kept = await client.call("session.keep", { sessionId: sid });
  appliedAt = Date.now(); // the watcher takes the kept mod over on the running app
  log("kept", kept.id);
  await sleep(1500);
  // The authoritative check: restart Mousepad on the file (the watcher re-applies
  // the kept mod), save it the way a person does, and look for the file in the
  // feature's own data. Retried with a fresh restart, as run.mjs does.
  const name = path.basename(FILE);
  let logged = 0;
  for (let attempt = 1; attempt <= 3 && logged < 2; attempt++) {
    await restartApp();
    logged = 0;
    for (let i = 0; i < 2; i++) {
      const before = snapshot(name);
      await personSaves();
      if (await until("the save in the data", () => snapshot(name) !== before, 8000, 500).catch(() => false)) logged++;
    }
    log(`attempt ${attempt}: ${logged} of 2 saves recorded for ${name}`);
  }
  const data = featureRows(name);
  state.data = data.all; saveState();
  log("feature data", JSON.stringify(data.all).slice(0, 800));
  check("after a restart, each Ctrl+S in Mousepad is recorded for the file in the feature's data (native hook → morse.backend → data)", logged >= 2, `${logged} of 2 saves`);
}

let code = 1;
try { await main(); code = results.length && results.every((r) => r.ok) ? 0 : 1; }
catch (e) { check("the run reached its end", false, e?.message || String(e)); log("run failed:", e?.stack || e); }
finally {
  state.results = results; state.minutes = +((Date.now() - t0) / 60000).toFixed(1); saveState();
  log("results", `${results.filter((r) => r.ok).length}/${results.length} passed`);
  if (process.env.MORSE_E2E_HOLD) await new Promise(() => {});
  const p = appPid(); if (p) { try { process.kill(p, "SIGTERM"); } catch {} }
  for (const c of kids.reverse()) { try { c.kill("SIGTERM"); } catch {} }
  await sleep(1000);
  process.exit(code);
}
