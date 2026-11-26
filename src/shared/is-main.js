// True when the module at metaUrl is the program node was asked to run, also
// when it was started through a symlink (the npm `morse` bin is one), whose
// path differs from the module's real path.
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

export function isMain(metaUrl, argv1 = process.argv[1]) {
  if (!argv1) return false;
  try { return pathToFileURL(realpathSync(argv1)).href === metaUrl; } catch { return false; }
}
