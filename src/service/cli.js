#!/usr/bin/env node
// morse — the universal shortcut, from the terminal. A thin client of the
// always-on service: it starts the daemon if it isn't running, then speaks
// JSON-RPC to it.
//
//   morse                      status
//   morse start | stop         the daemon
//   morse do "<request>" [--app name | --pid n]
//   morse apps                 the apps Morse can change right now
//   morse mods [rm|on|off|export|import <id|file>]
//   morse backend [start|stop]
//   morse doctor
//   morse install-login-item   start Morse at login

import { spawnNode } from "../shared/spawn-node.js";
import { promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { isMain } from "../shared/is-main.js";
import { createClient, ping } from "./client.js";
import { paint as P, shown, logo } from "./term.js";
import { paths } from "../shared/paths.js";
import { VERSION } from "./version.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DAEMON = path.join(HERE, "index.js");

function flags(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      const k = eq < 0 ? a.slice(2) : a.slice(2, eq);
      out[k] = eq < 0 ? (argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[++i] : true) : a.slice(eq + 1);
    } else out._.push(a);
  }
  return out;
}

async function ensureDaemon() {
  const { up } = await ping();
  if (up) return;
  // Through Morse's launcher when the app started this (src/shared/spawn-node.js).
  const child = spawnNode([DAEMON], { detached: true, stdio: "ignore", env: process.env });
  child.unref();
  // Wait for the socket to answer.
  for (let i = 0; i < 100; i++) {
    const r = await ping({ timeout: 400 });
    if (r.up) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Morse didn't start. See what went wrong in ${path.join(paths.logs, "service.log")}`);
}

async function withClient(fn) {
  await ensureDaemon();
  const client = createClient();
  try { return await fn(client); } finally { client.close(); }
}

// ---- commands ----
async function cmdStatus() {
  const { up, status } = await ping();
  if (!up) { console.log(`${P.d("○")} Morse is not running. Start it with ${P.b("morse start")}.`); return; }
  console.log(logo() + "\n");
  console.log(`  ${P.g("●")} running   ${P.d(`pid ${status.pid} · up ${fmtDuration(status.uptimeMs)}`)}`);
  console.log(`  shortcut  ${P.b(status.hotkey)}`);
  console.log(`  model     ${status.model && status.model !== "auto" ? status.model : "the default"}`);
  console.log(`  working   ${status.sessions} request(s) · watching ${status.watching} app(s)`);
  console.log(P.d(`  memory    ${status.memoryMb} MB`));
}

async function cmdStart() {
  const { up } = await ping();
  if (up) { console.log("Morse is already running."); return; }
  await ensureDaemon();
  console.log(`${P.g("●")} Morse is running.\n  Open the Morse app, then press ${P.b((await ping()).status?.hotkey || "the shortcut")} over any app.\n  Or use: morse do "what you want"`);
}

async function cmdStop() {
  const { up, status } = await ping();
  if (!up) { console.log("Morse is not running."); return; }
  // Ask it to stop (on Windows a signal can't let it put the apps back first);
  // a service too old to know `shutdown` gets the signal.
  const client = createClient();
  try { await client.call("shutdown", { reason: "morse stop" }); }
  catch {
    try { process.kill(status.pid, "SIGTERM"); }
    catch (e) { console.error(`Couldn't stop Morse (process ${status.pid}): ${e.message}`); process.exitCode = 1; return; }
  } finally { client.close(); }
  // It puts every app back as it was before it exits; wait for that.
  for (let i = 0; i < 100 && (await ping({ timeout: 300 })).up; i++) await new Promise((r) => setTimeout(r, 100));
  console.log("Morse stopped.");
}

async function cmdDo(f) {
  const request = f._.join(" ").trim();
  if (!request) { console.error("Say what you want. Example: morse do \"add a word count to this note\""); process.exitCode = 1; return; }
  await withClient(async (client) => {
    await client.open();
    await client.call("subscribe");
    let pid = f.pid != null ? Number(f.pid) : undefined;
    if (f.app) {
      const list = await client.call("targets.list");
      const hit = list.find((t) => t.name?.toLowerCase() === String(f.app).toLowerCase());
      if (!hit) throw new Error(`No open app called "${f.app}". See open apps with: morse apps`);
      pid = hit.pid;
    }
    const { sessionId, target } = await client.call("session.open", pid != null ? { pid } : {});
    console.log(`${P.b(shown(target.name))} ${P.d(target.exe || "")}`);

    // Interactive runs ask. Scripted runs (no terminal, or --yes) keep the
    // change and answer questions with the first choice; a permission is only
    // granted with --yes, since it can mean closing and reopening the app.
    const interactive = !!(process.stdin.isTTY && process.stdout.isTTY) && !f.yes;
    const rl = interactive ? readline.createInterface({ input: process.stdin, output: process.stdout }) : null;
    try {
      let lastStep = null;
      await new Promise((resolve) => {
        client.on(async (method, params) => {
          if (method !== "session.event" || params.sessionId !== sessionId) return;
          const e = params.event;
          try {
            if (e.type === "progress") console.log(P.d(`  … ${shown(e.line)}`));
            else if (e.type === "tool") console.log(P.d(`  · ${shown(e.label || e.name)}`));
            else if (e.type === "plan") {
              // Morse's own steps for this request: say each one as it starts.
              const now = (e.steps || []).find((st) => st?.state === "now")?.title;
              if (now && now !== lastStep) { lastStep = now; console.log(`  ${P.b("→")} ${shown(now)}`); }
            }
            else if (e.type === "preview") console.log(`  ${P.b("→")} Added to the app, still checking it: ${P.b(shown(e.mod?.title || "change"))}`);
            else if (e.type === "permission") {
              const grant = interactive ? /^y/i.test(await prompt(rl, `  ${P.y("?")} ${shown(describePermission(e.permission))} Allow? [y/N] `)) : f.yes === true;
              if (!interactive) console.log(P.d(`  · ${shown(describePermission(e.permission))} ${grant ? "(allowed, because of --yes)" : "(not allowed. Add --yes to allow it)"}`));
              await client.call("session.answer", { sessionId, id: e.id, grant });
            } else if (e.type === "question") {
              const ans = interactive ? await prompt(rl, `  ${P.y("?")} ${shown(e.question)} `) : (e.choices?.[0] || "");
              if (!interactive) console.log(P.d(`  ? ${shown(e.question)} → ${shown(ans || "(no answer)")}`));
              await client.call("session.answer", { sessionId, id: e.id, answer: ans });
            } else if (e.type === "done") {
              if (e.summary) console.log(`  ${P.g("✓")} ${shown(e.summary)}`);
              if (e.mod) {
                if (e.unseen) console.log(`  ${P.y("!")} ${e.unseen === "closed" ? `${shown(target.name)} is closed, so this isn't showing.` : `Morse can't see ${shown(target.name)}'s window, so this isn't on screen yet. Bring the window up to try it.`}`);
                const keep = interactive ? !/^n/i.test(await prompt(rl, `  Keep "${shown(e.mod.title)}"? [Y/n] `)) : true;
                if (!keep) { await client.call("session.undo", { sessionId }); console.log("  Undone. The app is as it was."); }
                else { const saved = await client.call("session.keep", { sessionId }); console.log(`  ${P.g("●")} Saved. It comes back each time you open the app. ${P.d(`To remove it: morse mods rm ${saved.id}`)}`); }
              } else if (!e.summary) console.log(`  ${P.g("✓")} Done`);
              resolve();
            } else if (e.type === "error") {
              console.error(`  ${P.r("✗")} ${shown(e.message)}${e.hint ? P.d(` — ${shown(e.hint)}`) : ""}`);
              process.exitCode = 1; resolve();
            } else if (e.type === "cancelled") resolve();
          } catch (err) { console.error(`  ${P.r("✗")} ${shown(err?.message || err)}`); process.exitCode = 1; resolve(); }
        });
        client.call("session.request", { sessionId, text: request }).catch((err) => { console.error(`  ${P.r("✗")} ${shown(err.message)}`); process.exitCode = 1; resolve(); });
      });
    } finally {
      rl?.close();
      await client.call("session.close", { sessionId }).catch(() => {});
    }
  });
}

async function cmdApps() {
  await withClient(async (client) => {
    const list = await client.call("targets.list");
    if (!list.length) { console.log(P.d("No open apps Morse can change right now.")); return; }
    for (const t of list) {
      const caps = t.capabilities || {};
      const ways = [["web", "web"], ["native", "code"], ["ui", "screen"]].filter(([k]) => caps[k]?.ok).map(([, w]) => w).join(", ") || "screen only";
      console.log(`${P.b(shown(t.name))} ${P.d(`pid ${t.pid}`)}  ${P.d(`can change: ${ways}`)}`);
    }
  });
}

async function cmdMods(f) {
  const [sub, arg] = f._;
  await withClient(async (client) => {
    if (!sub) {
      const mods = await client.call("mods.list");
      if (!mods.length) { console.log(P.d("Nothing saved yet. Press the shortcut over an app and describe a feature.")); return; }
      for (const m of mods) {
        console.log(`${m.active === false ? P.d("○") : P.w("●")} ${P.b(shown(m.title))} ${P.d(m.id)}  ${P.d(shown(m.match?.name || ""))}`);
        if (m.request) console.log(P.d(`    “${shown(m.request)}”`));
      }
      return;
    }
    if (!arg) { console.error(`Which one? Use: morse mods ${shown(sub)} <id>. Run morse mods to see the ids.`); process.exitCode = 1; return; }
    if (sub === "rm" || sub === "remove") { await client.call("mods.remove", { id: arg }); console.log(`Removed ${arg}.`); }
    else if (sub === "off") { await client.call("mods.toggle", { id: arg, active: false }); console.log(`Turned off ${arg}.`); }
    else if (sub === "on") { await client.call("mods.toggle", { id: arg, active: true }); console.log(`Turned on ${arg}.`); }
    else if (sub === "export") console.log(await client.call("mods.export", { id: arg }));
    else if (sub === "import") { const payload = await fs.readFile(arg, "utf8"); const m = await client.call("mods.import", { payload }); console.log(`Imported ${P.b(shown(m.title))} (${m.id}). It's off for now: read it first, then turn it on with morse mods on ${m.id}.`); if (m.missingFeatures?.length) console.log(`The file doesn't include its server part (${m.missingFeatures.map(shown).join(", ")}), so that part won't work here until Morse builds it.`); }
    else { console.error(`Unknown option: morse mods ${shown(sub)}. Use on, off, rm, export or import.`); process.exitCode = 1; }
  });
}

async function cmdBackend(f) {
  const sub = f._[0];
  await withClient(async (client) => {
    if (sub === "start") { const r = await client.call("backend.start"); console.log(`Morse Backend: ${P.g("●")} ${r.url}`); }
    else if (sub === "stop") { await client.call("backend.stop"); console.log("Morse Backend stopped."); }
    else { const s = await client.call("backend.status"); console.log(`Morse Backend: ${s.running ? P.g("● running") : P.d("○ stopped")}${s.mode ? P.d(` · ${s.mode}`) : ""}${s.url ? P.d(` · ${s.url}`) : ""}`); }
  });
}

// Plain names for the doctor rows (the row labels themselves stay stable).
const DOCTOR_NAMES = { node: "Node.js", system: "computer", folder: "Morse folder", hotkey: "shortcut", models: "models", rea: "app reader", decompiler: "decompiler", rizin: "Rizin", frida: "Frida", docker: "Docker", display: "screen" };

async function cmdDoctor() {
  await withClient(async (client) => {
    const { ok, rows } = await client.call("doctor");
    console.log(logo() + "\n");
    for (const r of rows) {
      const mark = r.ok === true ? P.g("✓") : r.ok === false ? P.y("!") : " ";
      console.log(`  ${(DOCTOR_NAMES[r.label] || r.label).padEnd(13)} ${mark} ${r.ok === false ? r.text : P.d(r.text)}`);
    }
    if (!ok) process.exitCode = 1;
  });
}

async function cmdInstallLoginItem(f) {
  const remove = f.remove === true || f._[0] === "remove";
  const r = await installLoginItem({ remove });
  console.log(r.message);
}

// Create the start-at-login entry for this platform.
export async function installLoginItem({ remove = false, platform = process.platform, home = os.homedir(), exec = process.execPath } = {}) {
  const daemonArgs = [DAEMON];
  if (platform === "darwin") {
    const dir = path.join(home, "Library", "LaunchAgents");
    const file = path.join(dir, "com.morse.service.plist");
    if (remove) { await fs.rm(file, { force: true }); return { ok: true, file, message: `Removed ${file}` }; }
    await fs.mkdir(dir, { recursive: true });
    const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.morse.service</string>
  <key>ProgramArguments</key><array>${[exec, ...daemonArgs].map((a) => `<string>${xml(a)}</string>`).join("")}</array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
</dict></plist>`;
    await fs.writeFile(file, plist);
    return { ok: true, file, message: `Morse will start at login.\n  ${file}\n  Load it now with: launchctl load ${file}` };
  }
  if (platform === "win32") {
    const dir = path.join(home, "AppData", "Roaming", "Microsoft", "Windows", "Start Menu", "Programs", "Startup");
    const file = path.join(dir, "Morse.cmd");
    if (remove) { await fs.rm(file, { force: true }); return { ok: true, file, message: `Removed ${file}` }; }
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(file, `@echo off\r\nstart "" "${exec}" "${DAEMON}"\r\n`);
    return { ok: true, file, message: `Morse will start at login.\n  ${file}` };
  }
  // Linux: a systemd user unit when systemd is present, else an XDG autostart entry.
  const systemdDir = path.join(home, ".config", "systemd", "user");
  const unit = path.join(systemdDir, "morse.service");
  if (remove) { await fs.rm(unit, { force: true }); const auto = path.join(home, ".config", "autostart", "morse.desktop"); await fs.rm(auto, { force: true }); return { ok: true, file: unit, message: `Removed ${unit}` }; }
  await fs.mkdir(systemdDir, { recursive: true });
  await fs.writeFile(unit, `[Unit]
Description=Morse service
After=graphical-session.target

[Service]
ExecStart=${sq(exec)} ${sq(DAEMON)}
Restart=on-failure

[Install]
WantedBy=default.target
`);
  // XDG autostart fallback for desktops without systemd --user.
  const autoDir = path.join(home, ".config", "autostart");
  await fs.mkdir(autoDir, { recursive: true });
  await fs.writeFile(path.join(autoDir, "morse.desktop"), `[Desktop Entry]
Type=Application
Name=Morse
Exec=${sq(exec)} ${sq(DAEMON)}
X-GNOME-Autostart-enabled=true
`);
  return { ok: true, file: unit, message: `Morse will start at login.\n  ${unit}\n  Enable it now with: systemctl --user enable --now morse` };
}

// ---- helpers ----
const xml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" }[c]));
// Quoted for a systemd ExecStart / desktop-entry Exec line.
const sq = (s) => `"${String(s).replace(/(["\\`$])/g, "\\$1")}"`;
function fmtDuration(ms) {
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60); if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60); return `${h}h ${m % 60}m`;
}
function prompt(rl, q) { return new Promise((resolve) => rl.question(q, (a) => resolve(a.trim()))); }
export function describePermission(p = {}) {
  if (p.kind === "feature") {
    // Everything the feature asks for, said in full: the person allows it knowingly or not at all.
    const asks = [];
    if ((p.hosts || []).length) asks.push(`connect to ${p.hosts.join(", ")}`);
    for (const n of p.secrets || []) asks.push(`use your ${p.labels?.[n] || n}${(p.saved || []).includes(n) ? " (saved)" : ""}`);
    if (p.hear) asks.push((p.hear.words || `hear ${p.hear.app || "the app"}'s sound while it is on`).replace(/^Hear/, "hear"));
    for (const c of p.commands || []) asks.push(`run ${c} on this computer`);
    for (const f of p.paths || []) asks.push(`read and change files in ${f}`);
    if (p.packages) asks.push("download its code packages from npm");
    return `${p.feature || "This feature"} wants to ${asks.length ? asks.join("; ") : "run on the Morse server"}.`;
  }
  // A command or a file, shown whole.
  if (p.kind === "host") {
    if (p.action === "run") return `Morse wants to run \`${p.command}\`${p.cwd ? ` in ${p.cwd}` : ""}${p.env?.length ? `, setting ${p.env.join(", ")}` : ""}.`;
    if (p.action === "clipboard") return "Morse wants to read what you copied (the clipboard).";
    if (p.action === "window") return `Morse wants to read the words in this window: ${p.path}.`;
    return `Morse wants to ${p.action === "write" ? "change" : "read"} ${p.path}.`;
  }
  const map = {
    relaunch: "Morse needs to reopen this app once to change it.",
    accessibility: "Morse needs macOS permission to use this app's buttons and menus.",
    automation: "Morse needs permission to control this app.",
    native: "Morse will look inside this app for the first time.",
    also: p.system ? `This feature wants to run whenever Morse runs, not only in ${p.app || "this app"}.` : `Morse wants to change ${p.app || "another app"} too, for this feature.`,
    hosts: `This feature wants to connect to: ${(p.hosts || []).join(", ")}.`,
    secret: `This feature needs a key: ${p.name || ""}.`,
  };
  return map[p.kind] || p.message || "Morse needs your permission.";
}

const HELP = `${logo()}

${P.b("use Morse")}
  morse                      is Morse running?
  morse start | stop         start or stop Morse in the background
  morse do "<what you want>" build a feature in the app in front  [--app name | --pid n] [--yes]
  morse apps                 open apps Morse can change

${P.b("your saved features")}
  morse mods                 list them
  morse mods on|off <id>     turn one on or off
  morse mods rm <id>         remove one
  morse mods export <id>     print one, to share
  morse mods import <file>   add one someone shared

${P.b("this computer")}
  morse backend [start|stop] the Morse Backend: runs your features' behind-the-scenes work
  morse doctor               check what works here
  morse install-login-item   start Morse when you log in  [--remove]

${P.d("Open the Morse app, press the shortcut over any app, and describe a feature.")}`;

export async function main(argv = process.argv.slice(2)) {
  const [cmd, ...rest] = argv;
  const f = flags(rest);
  try {
    switch (cmd) {
      case undefined: case "status": return await cmdStatus();
      case "-h": case "--help": case "help": return console.log(HELP);
      case "-v": case "--version": return console.log(`morse ${VERSION}`);
      case "start": return await cmdStart();
      case "stop": return await cmdStop();
      case "do": return await cmdDo(f);
      case "apps": return await cmdApps();
      case "mods": return await cmdMods(f);
      case "backend": return await cmdBackend(f);
      case "doctor": return await cmdDoctor();
      case "install-login-item": case "login-item": return await cmdInstallLoginItem(f);
      default: console.error(`Unknown command: ${shown(cmd)}\n`); console.log(HELP); process.exitCode = 1;
    }
  } catch (e) {
    console.error(`${P.r("✗")} ${e?.message || e}`);
    process.exitCode = 1;
  }
}

if (isMain(import.meta.url)) main();
