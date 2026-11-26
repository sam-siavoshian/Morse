// `doctor`: what works on this machine and why not. Agents found, REA and its
// analysis providers, Frida, Docker, OS permissions, the Morse folder, the
// hotkey. Everything takes its inputs as arguments so each platform's answers
// are testable on this Linux box.

import os from "node:os";
import path from "node:path";
import { promises as fs } from "node:fs";
import { execFile } from "node:child_process";
import { paths } from "../shared/paths.js";
import { defaultHotkey } from "./settings.js";

const which = (bin, env = process.env) =>
  new Promise((resolve) => {
    const cmd = process.platform === "win32" ? "where" : "command";
    const args = process.platform === "win32" ? [bin] : ["-v", bin];
    const file = process.platform === "win32" ? "where" : "/bin/sh";
    const run = process.platform === "win32" ? [bin] : ["-c", `command -v ${bin}`];
    execFile(file, run, { env, timeout: 4000 }, (err, out) => resolve(err ? null : String(out).trim().split(/\r?\n/)[0] || null));
  });

// rows: [{ label, ok: true|false|null, text }]. ok=null is informational.
export async function doctor({ comp = null, settings = null, env = process.env, platform = process.platform, home = paths.home } = {}) {
  const rows = [];
  const row = (label, ok, text) => rows.push({ label, ok, text });

  row("node", null, process.version);
  row("system", null, `${platform === "darwin" ? "macOS" : platform === "win32" ? "Windows" : "Linux"} (${process.arch})`);

  // The Morse folder holds settings and keys.
  try {
    const st = await fs.stat(home);
    if (platform !== "win32" && (st.mode & 0o077)) row("folder", null, `${home} (readable by other users; chmod 700 to lock it down)`);
    else row("folder", true, `${home} (only you can open it)`);
  } catch { row("folder", null, `${home} (made on first save)`); }

  // Hotkey
  const hk = settings ? (await settings.resolved()).effectiveHotkey : defaultHotkey();
  row("hotkey", null, `${hk} opens Morse over any app`);

  // Agents
  const claude = await which("claude", env);
  const codex = await which("codex", env);
  row("claude", claude ? true : null, claude || "not found (install Claude Code, or set an API key)");
  row("codex", codex ? true : null, codex || "not found");
  if (!claude && !codex && !env.ANTHROPIC_API_KEY && !env.OPENAI_API_KEY)
    row("agent", false, "No coding agent found. Install Claude Code or Codex, or set an API key, so Morse has something to write with.");
  else row("agent", true, claude ? "Claude Code" : codex ? "Codex" : "API key");

  // REA
  if (comp?.rea?.ensureRea) {
    try { const r = await comp.rea.ensureRea(); row("rea", r.ok, r.ok ? `ready${r.version ? ` (${r.version})` : ""}` : (r.reason || "not available")); }
    catch (e) { row("rea", false, e?.message || "not available"); }
  } else {
    const npx = await which("npx", env);
    row("rea", npx ? null : false, npx ? "will be provisioned on first use (via npx)" : "needs Node/npx to provision REA");
  }

  // Native instrumentation (Frida) — the native adapter uses the `frida` Node
  // module (an optional dependency), not the `frida` CLI, so probe the module.
  let frida = false, fridaDetail = "not installed (native app changes need Frida; web and UI changes don't)";
  try { await import("frida"); frida = true; fridaDetail = "ready (frida Node module)"; }
  catch { /* optional dependency absent */ }
  row("frida", frida ? true : null, fridaDetail);

  // Backend (Docker, else a plain Node child)
  const docker = await which("docker", env);
  row("docker", docker ? true : null, docker ? `${docker} (Morse Backend runs in a container)` : "not found (Morse Backend runs as a Node process instead)");

  // OS permissions
  if (platform === "darwin") {
    row("permissions", null, "macOS asks for Accessibility/Automation the first time Morse drives an app's UI; grant it in System Settings › Privacy.");
  } else if (platform === "linux") {
    const display = env.WAYLAND_DISPLAY ? `Wayland (${env.WAYLAND_DISPLAY})` : env.DISPLAY ? `X11 (${env.DISPLAY})` : "";
    row("display", display ? true : false, display || "No DISPLAY/WAYLAND_DISPLAY: the overlay can't draw its window here.");
  } else {
    row("permissions", null, "Windows needs no extra permission for the overlay or the hotkey.");
  }

  const ok = rows.every((r) => r.ok !== false);
  return { ok, rows };
}
