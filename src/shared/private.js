// Morse's folder is private to the person. The daemon and the Morse Backend
// call lockDownHome() as they start:
//   - umask 077, so every file they create from then on (mods, logs, feature
//     databases, blobs, work folders) is 0600 and every folder 0700, whatever
//     the person's own umask is;
//   - ~/.morse itself 0700, and the files that hold keys and tokens 0600, even
//     when an older Morse made them with looser modes.
// POSIX only: Windows keeps files under the user's profile, which other
// standard users can't read.

import { promises as fs } from "node:fs";
import path from "node:path";

export const SECRET_FILES = ["settings.json", "credits.json", "account.json", "install-id", "backend/token", "backend/manager.json", "backend/secrets.json", "backend/granted.json", "keys.vault", "keys.key", "keys.key.dpapi", "ideas.json"];

export async function lockDownHome({ home, platform = process.platform, umask = true } = {}) {
  if (platform === "win32") return { locked: false };
  if (umask) process.umask(0o077);
  await fs.mkdir(home, { recursive: true, mode: 0o700 }).catch(() => {});
  await fs.chmod(home, 0o700).catch(() => {});
  for (const dir of ["backend", "logs", "mods", "work", "dossiers"]) {
    await fs.chmod(path.join(home, dir), 0o700).catch(() => {});
  }
  for (const f of SECRET_FILES) await fs.chmod(path.join(home, f), 0o600).catch(() => {});
  return { locked: true };
}
