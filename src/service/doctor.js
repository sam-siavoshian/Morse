// `doctor`: what works on this machine and why not. Morse's models, REA and its
// analysis providers, Frida, Docker, OS permissions, the Morse folder, the
// hotkey. Everything takes its inputs as arguments so each platform's answers
// are testable on this Linux box.

import os from "node:os";
import path from "node:path";
import { promises as fs } from "node:fs";
import { execFile } from "node:child_process";
import { paths } from "../shared/paths.js";
import { defaultHotkey } from "./settings.js";
import { linuxReadiness } from "../adapters/ui/ax.js";
import { analysisRows } from "../rea/provision.js";
import { fridaStatus } from "../adapters/native/frida.js";
import { npmScript } from "../shared/npm.js";

const which = (bin, env = process.env) =>
  new Promise((resolve) => {
    const file = process.platform === "win32" ? "where" : "/bin/sh";
    const run = process.platform === "win32" ? [bin] : ["-c", `command -v ${bin}`];
    execFile(file, run, { env, timeout: 4000 }, (err, out) => resolve(err ? null : String(out).trim().split(/\r?\n/)[0] || null));
  });

// rows: [{ label, ok: true|false|null, text }]. ok=null is informational.
export async function doctor({ comp = null, settings = null, env = process.env, platform = process.platform, home = paths.home, run } = {}) {
  const rows = [];
  const row = (label, ok, text) => rows.push({ label, ok, text });

  row("node", null, process.version);
  row("system", null, `${platform === "darwin" ? "macOS" : platform === "win32" ? "Windows" : "Linux"} (${process.arch})`);

  // The Morse folder holds settings and keys.
  try {
    const st = await fs.stat(home);
    if (platform !== "win32" && (st.mode & 0o077)) row("folder", null, `${home} (other people on this computer can open it. To fix: chmod 700 ${home})`);
    else row("folder", true, `${home} (only you can open it)`);
  } catch { row("folder", null, `${home} (made the first time Morse saves something)`); }

  // Hotkey
  const hk = settings ? (await settings.resolved()).effectiveHotkey : defaultHotkey();
  row("hotkey", null, `${hk} opens Morse over any app, while the Morse app is open`);

  // Morse's models: through Morse's server once signed in, or (development)
  // with an OpenAI key on this computer.
  if (env.OPENAI_API_KEY) row("models", true, "Morse's models run with the OpenAI key on this computer (for development)");
  else if (env.MORSE_CLOUD_URL) row("models", null, "Morse's models run through Morse's server once you sign in (Settings, Account)");
  else row("models", false, "Morse's models need Morse's server, which this copy of Morse isn't set up for (MORSE_CLOUD_URL)");

  // REA
  if (comp?.rea?.ensureRea) {
    try {
      const r = await comp.rea.ensureRea();
      const ok = r.ok ?? r.available;
      row("rea", ok, ok ? `ready${r.version ? ` (${r.version})` : ""}` : (r.reason || r.diagnostics?.[0] || "not ready"));
      for (const a of analysisRows(r)) row(a.label, a.ok, a.text);
    }
    catch (e) { row("rea", false, e?.message || "not ready"); }
  } else {
    const npx = npmScript("npx") || (platform !== "win32" && await which("npx", env));
    row("rea", npx ? null : false, npx ? "will be downloaded the first time it's needed" : "can't be downloaded: npx is missing. Reinstall Morse.");
  }

  // Native instrumentation (Frida): the `frida` Node module, which Morse
  // downloads the first time it's needed (src/adapters/native/frida.js).
  // Looked for, never loaded: loading it would keep its native core resident
  // in the daemon for nothing.
  const frida = fridaStatus({ home });
  if (frida === "bundled" || frida === "installed") row("frida", true, "installed");
  else if (frida === "downloadable") row("frida", null, "downloaded the first time Morse needs it (about 50 MB). Only needed for apps that aren't built like web pages.");
  else row("frida", null, frida.unavailable);

  // Backend (Docker, else a plain Node child)
  const docker = await which("docker", env);
  row("docker", docker ? true : null, docker ? `${docker} (the Morse Backend will run inside Docker)` : "not installed. That's fine: the Morse Backend runs as a normal program instead.");

  // OS permissions
  if (platform === "darwin") {
    row("permissions", null, "The first time Morse uses an app's buttons and menus, macOS asks for permission. Allow it in System Settings › Privacy & Security.");
  } else if (platform === "linux") {
    const display = env.WAYLAND_DISPLAY ? `Wayland (${env.WAYLAND_DISPLAY})` : env.DISPLAY ? `X11 (${env.DISPLAY})` : "";
    row("display", display ? true : false, display || "No screen found (DISPLAY and WAYLAND_DISPLAY aren't set), so Morse can't show its bar. Run Morse from your desktop, not over SSH.");
    // Using any app's buttons and menus, and drawing over its window.
    if (display) for (const r of await linuxReadiness({ env, ...(run && { run }) })) rows.push(r);
  } else {
    row("permissions", null, "None needed on Windows.");
  }

  const ok = rows.every((r) => r.ok !== false);
  return { ok, rows };
}
