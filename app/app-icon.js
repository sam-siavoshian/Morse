// The app's own icon, as a PNG data URL the overlay draws beside its name.
//
// macOS: read straight from the bundle. Asking the OS for a .app's icon
// (Electron's app.getFileIcon did) gets, on macOS 26, the blank placeholder for
// every app (Ghostty, Spotify, ...). So the bundle's own icon file is converted with
// sips (built into macOS): Info.plist names it (CFBundleIconFile, else
// CFBundleIconName), and it lives in Contents/Resources. getFileIcon is the
// fallback when that fails (the host's app.fileIcon). Windows: getFileIcon on the executable works.
// Linux: the OS only has a generic file icon, so the overlay shows a plain window.
//
// Everything runs through execFile (no shell), and the icon name from the
// app's Info.plist is reduced to a bare file name, so a bundle can't point
// Morse at a file outside its own Resources folder.

import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

const SIZE = 64;                       // drawn at 32 CSS px; 64 keeps it sharp on a 2x screen
const TIMEOUT_MS = 3000;
const MAX_CACHE = 64;

const run = (cmd, args) => new Promise((resolve, reject) => {
  execFile(cmd, args, { timeout: TIMEOUT_MS, maxBuffer: 1 << 20 }, (err, stdout) => (err ? reject(err) : resolve(String(stdout))));
});

/**
 * createAppIcon({ platform, getFileIcon, run?, readFile?, stat?, tmpdir? })
 *   → iconFor(target) → Promise<string | undefined>
 * getFileIcon(file) → Promise<{ isEmpty(), toDataURL() }> (app.getFileIcon in app/host/electron.js).
 */
export function createAppIcon({ platform = process.platform, getFileIcon, run: runCmd = run, readFile = fs.readFile, stat = fs.stat, rm = fs.rm, tmpdir = os.tmpdir() } = {}) {
  const cache = new Map(); // bundle path -> { stamp, url }

  async function fromBundle(bundle) {
    const plist = path.join(bundle, "Contents", "Info.plist");
    const stamp = (await stat(plist)).mtimeMs;
    const hit = cache.get(bundle);
    if (hit && hit.stamp === stamp) return hit.url;
    let name = "";
    for (const key of ["CFBundleIconFile", "CFBundleIconName"]) {
      name = (await runCmd("/usr/bin/plutil", ["-extract", key, "raw", "-o", "-", plist]).catch(() => "")).trim();
      if (name) break;
    }
    name = path.basename(name);
    if (!name || name === "." || name === "..") return undefined;
    const file = path.join(bundle, "Contents", "Resources", path.extname(name) ? name : `${name}.icns`);
    const out = path.join(tmpdir, `morse-icon-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}.png`);
    try {
      await runCmd("/usr/bin/sips", ["-s", "format", "png", "--resampleHeightWidthMax", String(SIZE), file, "--out", out]);
      const png = await readFile(out);
      if (!png.length) return undefined;
      const url = `data:image/png;base64,${png.toString("base64")}`;
      if (cache.size >= MAX_CACHE) cache.delete(cache.keys().next().value);
      cache.set(bundle, { stamp, url });
      return url;
    } finally {
      await rm(out, { force: true }).catch(() => {});
    }
  }

  async function fromOs(file) {
    if (typeof getFileIcon !== "function") return undefined;
    const img = await getFileIcon(file);
    return img && !img.isEmpty() ? img.toDataURL() : undefined;
  }

  return async function iconFor(target) {
    if (platform === "linux") return undefined;
    const bundle = typeof target?.bundle === "string" && /\.app\/?$/i.test(target.bundle) ? target.bundle.replace(/\/$/, "") : null;
    if (platform === "darwin" && bundle) {
      try { const url = await fromBundle(bundle); if (url) return url; } catch {}
    }
    const file = target?.bundle || target?.exe;
    if (!file) return undefined;
    try { return await fromOs(file); } catch { return undefined; }
  };
}
