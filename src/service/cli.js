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

import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { isMain } from "../shared/is-main.js";
import { createClient, ping } from "./client.js";
import { paint as P, shown, logo } from "./term.js";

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
  const child = spawn(process.execPath, [DAEMON], { detached: true, stdio: "ignore", env: process.env });
  child.unref();
  // Wait for the socket to answer.
  for (let i = 0; i < 100; i++) {
    const r = await ping({ timeout: 400 });
    if (r.up) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("The Morse service didn't come up. Run `morse doctor`.");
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
  console.log(`  hotkey    ${P.b(status.hotkey)}`);
  console.log(`  agent     ${status.agent}${status.model && status.model !== "auto" ? ` · ${status.model}` : ""}`);
  console.log(`  sessions  ${status.sessions}   watching ${status.watching} app(s)`);
  console.log(P.d(`  memory    ${status.memoryMb} MB`));
}

async function cmdStart() {
  const { up } = await ping();
  if (up) { console.log("Morse is already running."); return; }
  await ensureDaemon();
  console.log(`${P.g("●")} Morse is running. Press ${P.b((await ping()).status?.hotkey || "the hotkey")} over any app.`);
}

async function cmdStop() {
  const { up, status } = await ping();
  if (!up) { console.log("Morse is not running."); return; }
  try { process.kill(status.pid, "SIGTERM"); }
  catch (e) { console.error(`Couldn't stop pid ${status.pid}: ${e.message}`); process.exitCode = 1; return; }
  // It puts every app back as it was before it exits; wait for that.
  for (let i = 0; i < 100 && (await ping({ timeout: 300 })).up; i++) await new Promise((r) => setTimeout(r, 100));
  console.log("Morse stopped.");
}

async function cmdDo(f) {
  const request = f._.join(" ").trim();
  if (!request) { console.error("Say what you want: morse do \"remove the sidebar\""); process.exitCode = 1; return; }
  await withClient(async (client) => {
    await client.open();
    await client.call("subscribe");
    let pid = f.pid != null ? Number(f.pid) : undefined;
    if (f.app) {
      const list = await client.call("targets.list");
      const hit = list.find((t) => t.name?.toLowerCase() === String(f.app).toLowerCase());
      if (!hit) throw new Error(`No open app named "${f.app}". Try: morse apps`);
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
      await new Promise((resolve) => {
        client.on(async (method, params) => {
          if (method !== "session.event" || params.sessionId !== sessionId) return;
          const e = params.event;
          try {
            if (e.type === "progress") console.log(P.d(`  … ${shown(e.line)}`));
            else if (e.type === "tool") console.log(P.d(`  · ${shown(e.label || e.name)}`));
            else if (e.type === "preview") console.log(`  ${P.g("✓")} Live in the app: ${P.b(shown(e.mod?.title || "change"))}`);
            else if (e.type === "permission") {
              const grant = interactive ? /^y/i.test(await prompt(rl, `  ${P.y("?")} ${shown(describePermission(e.permission))} Allow? [y/N] `)) : f.yes === true;
              if (!interactive) console.log(P.d(`  · ${shown(describePermission(e.permission))} ${grant ? "(allowed by --yes)" : "(not allowed; pass --yes to allow)"}`));
              await client.call("session.answer", { sessionId, id: e.id, grant });
            } else if (e.type === "question") {
              const ans = interactive ? await prompt(rl, `  ${P.y("?")} ${shown(e.question)} `) : (e.choices?.[0] || "");
              if (!interactive) console.log(P.d(`  ? ${shown(e.question)} → ${shown(ans || "(no answer)")}`));
              await client.call("session.answer", { sessionId, id: e.id, answer: ans });
            } else if (e.type === "done") {
              if (e.summary) console.log(`  ${P.g("✓")} ${shown(e.summary)}`);
              if (e.mod) {
                const keep = interactive ? !/^n/i.test(await prompt(rl, `  Keep "${shown(e.mod.title)}"? [Y/n] `)) : true;
                if (!keep) { await client.call("session.undo", { sessionId }); console.log("  Undone."); }
                else { const saved = await client.call("session.keep", { sessionId }); console.log(`  ${P.g("●")} Saved as a mod. ${P.d(`Undo it with: morse mods rm ${saved.id}`)}`); }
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
      const ways = ["web", "native", "ui"].filter((k) => caps[k]?.ok).join(", ") || P.d("ui only");
      console.log(`${P.b(shown(t.name))} ${P.d(`pid ${t.pid} · ${t.kind || "?"}`)}  ${P.d(ways)}`);
    }
  });
}

async function cmdMods(f) {
  const [sub, arg] = f._;
  await withClient(async (client) => {
    if (!sub) {
      const mods = await client.call("mods.list");
      if (!mods.length) { console.log(P.d("No mods yet. Press the hotkey over an app and ask for a change.")); return; }
      for (const m of mods) {
        console.log(`${m.active === false ? P.d("○") : P.w("●")} ${P.b(shown(m.title))} ${P.d(m.id)}  ${P.d(shown(m.match?.name || ""))}`);
        if (m.request) console.log(P.d(`    “${shown(m.request)}”`));
      }
      return;
    }
    if (!arg) { console.error(`Which mod? morse mods ${shown(sub)} <id>  (ids are in: morse mods)`); process.exitCode = 1; return; }
    if (sub === "rm" || sub === "remove") { await client.call("mods.remove", { id: arg }); console.log(`Removed ${arg}.`); }
    else if (sub === "off") { await client.call("mods.toggle", { id: arg, active: false }); console.log(`Turned off ${arg}.`); }
    else if (sub === "on") { await client.call("mods.toggle", { id: arg, active: true }); console.log(`Turned on ${arg}.`); }
    else if (sub === "export") console.log(await client.call("mods.export", { id: arg }));
    else if (sub === "import") { const payload = await fs.readFile(arg, "utf8"); const m = await client.call("mods.import", { payload }); console.log(`Imported ${P.b(shown(m.title))} (${m.id}).`); }
    else { console.error(`Unknown: morse mods ${shown(sub)}`); process.exitCode = 1; }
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

async function cmdDoctor() {
  await withClient(async (client) => {
    const { ok, rows } = await client.call("doctor");
    console.log(logo() + "\n");
    for (const r of rows) {
      const mark = r.ok === true ? P.g("✓") : r.ok === false ? P.y("!") : " ";
      console.log(`  ${r.label.padEnd(12)} ${mark} ${r.ok === false ? r.text : P.d(r.text)}`);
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
function describePermission(p = {}) {
  const map = {
    relaunch: "Morse needs to reopen this app once to change it.",
    accessibility: "Morse needs macOS Accessibility permission to drive this app.",
    automation: "Morse needs permission to control this app.",
    native: "Morse will look inside this app for the first time.",
    hosts: `This feature wants to reach: ${(p.hosts || []).join(", ")}.`,
    secret: `This feature needs a secret: ${p.name || ""}.`,
  };
  return map[p.kind] || p.message || "Morse needs your permission.";
}

const HELP = `${logo()}

${P.b("the shortcut")}
  morse                      is Morse running, and how
  morse start | stop         start or stop the background service
  morse do "<request>"       change the frontmost app from here  [--app name | --pid n] [--yes]
  morse apps                 apps Morse can change right now

${P.b("your mods")}
  morse mods                 list your mods
  morse mods on|off|rm <id>  turn a mod on/off, or remove it
  morse mods export <id>     share a mod
  morse mods import <file>   add a shared mod

${P.b("this machine")}
  morse backend [start|stop] the local Morse Backend
  morse doctor               what works here, and why not
  morse install-login-item   start Morse at login  [--remove]

${P.d("Press the hotkey over any app and say what you want. No app list, no setup.")}`;

export async function main(argv = process.argv.slice(2)) {
  const [cmd, ...rest] = argv;
  const f = flags(rest);
  try {
    switch (cmd) {
      case undefined: case "status": return await cmdStatus();
      case "-h": case "--help": case "help": return console.log(HELP);
      case "-v": case "--version": return console.log("morse 2.0.0");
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
