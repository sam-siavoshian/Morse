// Where Morse keeps its files. MORSE_HOME overrides ~/.morse (tests use it).
import os from "node:os";
import path from "node:path";

export const HOME = process.env.MORSE_HOME || path.join(os.homedir(), ".morse");

export const paths = {
  home: HOME,
  socket: process.platform === "win32" ? "\\\\.\\pipe\\morse-service" : path.join(HOME, "service.sock"),
  mods: path.join(HOME, "mods"),
  dossiers: path.join(HOME, "dossiers"),
  work: path.join(HOME, "work"),
  backend: path.join(HOME, "backend"),
  backendFeatures: path.join(HOME, "backend", "features"),
  settings: path.join(HOME, "settings.json"),
  logs: path.join(HOME, "logs"),
};
