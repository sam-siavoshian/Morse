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
