// Where Morse keeps its files. MORSE_HOME overrides ~/.morse (tests use it).
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

export const HOME = process.env.MORSE_HOME || path.join(os.homedir(), ".morse");

// Windows named pipes live in one machine-wide namespace, not in a folder, so
// the pipe's name carries a hash of this Morse home: each user (and each
// MORSE_HOME, as tests use) gets its own service, and one never answers for
// another.
export function windowsPipe(home = HOME, name = "morse-service") {
  return `\\\\.\\pipe\\${name}-${crypto.createHash("sha256").update(path.win32.resolve(home).toLowerCase()).digest("hex").slice(0, 16)}`;
}

export const paths = {
  home: HOME,
  socket: process.platform === "win32" ? windowsPipe(HOME) : path.join(HOME, "service.sock"),
  mods: path.join(HOME, "mods"),
  dossiers: path.join(HOME, "dossiers"),
  work: path.join(HOME, "work"),
  backend: path.join(HOME, "backend"),
  backendFeatures: path.join(HOME, "backend", "features"),
  imports: path.join(HOME, "imports"),        // server parts of imported changes, until the person turns them on
  settings: path.join(HOME, "settings.json"),
  credits: path.join(HOME, "credits.json"),
  ideas: path.join(HOME, "ideas.json"),       // the empty box's ideas waiting for each app (0600)
  account: path.join(HOME, "account.json"),     // the Morse account's session (0600)
  installId: path.join(HOME, "install-id"),   // anonymous, random; the only id usage reports carry before sign-in
  logs: path.join(HOME, "logs"),
  backups: path.join(HOME, "backups"),        // files host_write changed, as they were before (0700, kept 30 days)
};
