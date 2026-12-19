// Places on this computer that Morse's tools and features never read or write,
// whatever the person allowed: sign-in keys, saved passwords and tokens, and
// Morse's own folder (its account session, saved keys, settings, grants).
//
// A place is matched two ways, so no spelling of a path gets around it:
//   - by name, compared case-insensitively where the disk is (macOS, Windows)
//     and with macOS's /System/Volumes/Data prefix taken off;
//   - by identity: the device and inode of each folder that exists, compared
//     with every existing folder above the path (case, links, firmlinks and
//     Windows short names all lead to the same folder).
//
// Used by src/agent/bridge.js (host_read, host_write, host_run's folder) and
// by the Morse Backend (a feature's fs_local files and ctx.exec folder).
// isAutorun (below) is the second list, for writes only.

import os from "node:os";
import path from "node:path";
import { statSync, realpathSync } from "node:fs";

/** Morse's own folder: MORSE_HOME, else ~/.morse. */
export const morseHome = (env = process.env, home = os.homedir()) => path.resolve(env.MORSE_HOME || path.join(home, ".morse"));

export function sensitiveRoots({ home = os.homedir(), morse = morseHome(process.env, home) } = {}) {
  const h = (...p) => path.join(home, ...p);
  return [
    h(".ssh"), h(".gnupg"), h(".aws"), h(".azure"), h(".kube"), h(".docker"), h(".netrc"), h(".npmrc"), h(".pypirc"),
    h(".git-credentials"), h(".password-store"), h(".config", "gh"), h(".config", "gcloud"), h(".local", "share", "keyrings"),
    h("Library", "Keychains"), h("Library", "Cookies"),
    h("AppData", "Roaming", "Microsoft", "Credentials"), h("AppData", "Roaming", "Microsoft", "Protect"),
    h("AppData", "Local", "Microsoft", "Credentials"),
    "/etc/shadow", "/etc/sudoers", "/private/etc/sudoers", "/private/etc/master.passwd",
    "/proc", // a process's environment and memory (the backend's token among them)
    morse,
  ].map((p) => path.resolve(p));
}

// Places that make a program run later by themselves: the shell's startup
// files, login and launch agents, autostart entries, scheduled jobs, git's
// hooks and config. Writing one plants a program that runs every time the
// person logs in, opens a terminal or uses git. Morse's agent runs without
// asking (autopilot), and a page it reads can try to talk it into anything,
// so these are never written by its tools or by a feature, whatever was
// allowed. Reading them stays as allowed as any other file.
export function autorunPlaces({ home = os.homedir() } = {}) {
  const h = (...p) => path.join(home, ...p);
  return [
    // Shells
    h(".profile"), h(".bashrc"), h(".bash_profile"), h(".bash_login"), h(".bash_logout"),
    h(".zshrc"), h(".zshenv"), h(".zprofile"), h(".zlogin"), h(".zlogout"), h(".zshrc.d"),
    h(".kshrc"), h(".cshrc"), h(".tcshrc"), h(".login"), h(".logout"), h(".inputrc"),
    h(".config", "fish"), h(".config", "nushell"), h(".config", "powershell"),
    h("Documents", "PowerShell"), h("Documents", "WindowsPowerShell"),
    // Login items, launch agents, autostart, timers, cron
    h("Library", "LaunchAgents"), "/Library/LaunchAgents", "/Library/LaunchDaemons", "/Library/StartupItems",
    "/System/Library/LaunchAgents", "/System/Library/LaunchDaemons",
    h(".config", "autostart"), h(".config", "systemd"), h(".local", "share", "systemd"), "/etc/xdg/autostart",
    "/etc/systemd", "/lib/systemd", "/usr/lib/systemd", "/etc/init.d", "/etc/rc.local",
    "/etc/cron.d", "/etc/cron.daily", "/etc/cron.hourly", "/etc/cron.weekly", "/etc/cron.monthly", "/etc/crontab",
    "/var/spool/cron", "/usr/lib/cron", "/private/var/at", "/var/at",
    "/etc/profile", "/etc/profile.d", "/etc/bashrc", "/etc/bash.bashrc", "/etc/zshrc", "/etc/zprofile", "/etc/zshenv",
    "/private/etc/profile", "/private/etc/bashrc", "/private/etc/zshrc", "/private/etc/zprofile", "/private/etc/zshenv",
    h("AppData", "Roaming", "Microsoft", "Windows", "Start Menu", "Programs", "Startup"),
    ...(process.platform === "win32" ? [path.join(process.env.ProgramData || "C:\\ProgramData", "Microsoft", "Windows", "Start Menu", "Programs", "Startup")] : []),
    // Git runs these on every command
    h(".gitconfig"), h(".config", "git"),
  ].map((p) => path.resolve(p));
}

// Inside any git repository: its hooks run on commit, checkout, push...
const GIT_HOOKS = /[\\/]\.git[\\/](hooks|config)([\\/]|$)/i;

/** True when writing p would plant something that runs by itself later (autorunPlaces, or a repository's .git/hooks and .git/config). */
export function isAutorun(p, places = autorunPlaces(), platform = process.platform) {
  const abs = path.resolve(String(p));
  if (GIT_HOOKS.test(abs)) return true;
  let real = null;
  try { real = realpathSync.native(abs); } catch {}
  if (real && GIT_HOOKS.test(real)) return true;
  return isSensitive(abs, places, platform);
}

const caseless = (platform) => platform === "darwin" || platform === "win32";
/** A path as compared by name: no firmlink prefix, one case on caseless disks. */
export function nameKey(p, platform = process.platform) {
  let s = path.resolve(String(p));
  if (platform === "darwin") s = s.replace(/^\/System\/Volumes\/Data(?=\/|$)/i, "") || "/";
  if (platform === "win32") s = s.replace(/^\\\\\?\\/, "");
  return caseless(platform) ? s.toLowerCase() : s;
}
const inside = (root, p) => p === root || p.startsWith(root.endsWith(path.sep) ? root : root + path.sep);

function realish(p) {
  try { return realpathSync.native(p); } catch { return null; }
}
const idOf = (p) => { try { const s = statSync(p); return `${s.dev}:${s.ino}`; } catch { return null; } };

/**
 * True when p (absolute; it need not exist yet) is one of the sensitive places
 * or inside one. roots: from sensitiveRoots().
 */
export function isSensitive(p, roots = sensitiveRoots(), platform = process.platform) {
  const abs = path.resolve(String(p));
  // By name: the path as given, and where its existing part really leads.
  const names = new Set([nameKey(abs, platform)]);
  let probe = abs, rest = "";
  for (;;) {
    const real = realish(probe);
    if (real) { names.add(nameKey(path.join(real, rest), platform)); break; }
    const up = path.dirname(probe);
    if (up === probe) break;
    rest = rest ? path.join(path.basename(probe), rest) : path.basename(probe);
    probe = up;
  }
  const rootNames = [];
  for (const r of roots) {
    rootNames.push(nameKey(r, platform));
    const real = realish(r);
    if (real) rootNames.push(nameKey(real, platform));
  }
  for (const n of names) if (rootNames.some((r) => inside(r, n))) return true;
  // By identity: any existing folder at or above the path is a sensitive one.
  const ids = new Set(roots.map(idOf).filter(Boolean));
  if (!ids.size) return false;
  probe = abs;
  for (;;) {
    const id = idOf(probe);
    if (id && ids.has(id)) return true;
    const up = path.dirname(probe);
    if (up === probe) return false;
    probe = up;
  }
}
