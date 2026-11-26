// True when the module at metaUrl is the program node was asked to run, also
// when it was started through a symlink (the npm `morse` bin is one), whose
// path differs from the module's real path. Both sides go through the OS's
// own realpath, so a Windows short name (C:\Users\RUNNER~1\…) on one side and
// the long name on the other still match.
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

const real = (p) => { try { return realpathSync.native(p); } catch { return null; } };

export function isMain(metaUrl, argv1 = process.argv[1]) {
  if (!argv1) return false;
  let self;
  try { self = fileURLToPath(metaUrl); } catch { return false; }
  const a = real(argv1), b = real(self);
  if (!a || !b) return false;
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}
