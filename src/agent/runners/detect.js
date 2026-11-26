// Find an executable on PATH, the same way the v1 harness did (daemon/harness.js).
import path from "node:path";
import { statSync, accessSync, constants } from "node:fs";

export function which(cmd, envPath = process.env.PATH || "") {
  const exts = process.platform === "win32" ? (process.env.PATHEXT || ".EXE;.CMD;.BAT").split(";").map((e) => e.toLowerCase()) : [""];
  for (const dir of envPath.split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const p = path.join(dir, cmd + ext);
      try {
        if (!statSync(p).isFile()) continue;
        if (process.platform !== "win32") accessSync(p, constants.X_OK);
        return p;
      } catch {}
    }
  }
  return null;
}
