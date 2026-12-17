// Frida for the native adapter: found where it's installed, or downloaded the
// first time it's needed.
//
// The Morse app doesn't ship Frida (about 50 MB a platform). The first time
// the native adapter needs it, it's installed into <MORSE_HOME>/modules/frida
// from the pins in app/ondemand/frida (made by app/scripts/frida-pins.mjs):
//
//   1. `npm ci --omit=dev --ignore-scripts` against the pinned package-lock.json,
//      with the npm beside the Node running Morse (src/shared/npm.js), no
//      shell. npm checks every package against its integrity hash.
//   2. Frida's native part, which its own install script would download from
//      GitHub unchecked (or build from source), is downloaded here over HTTPS
//      and refused unless its SHA-256 matches binding.json. Only
//      build/frida_binding.node is taken out of it, to a fixed path.
//   3. The whole folder is checked against files.json (below) and renamed into
//      place, with `.ok` (the pins' stamp) written last. A folder without the
//      matching `.ok` (a crash mid-install, older pins) isn't used: it's
//      installed again.
//
// Checked again before every load. <MORSE_HOME> is the person's own folder,
// so anything running as them can change what's in it, and whatever Morse
// loads runs inside Morse's service, with the permissions macOS gave Morse.
// So `.ok` only says an install finished; what's trusted is files.json, which
// ships inside the app (signed with it) and lists the SHA-256 of every file
// the install may hold: each npm package's files, hashed from the tarballs
// whose integrity the lock pins, and the native part. Before a load:
//
//   - the folder must hold exactly those files (plus .ok): no other file, no
//     link, nothing missing;
//   - each file is read once and hashed; nothing is loaded unless all match;
//   - the load happens from a new private folder (fs.mkdtemp under the temp
//     folder, 0700, a random name), never from <MORSE_HOME>: the native part
//     is copied there (hashed as it's copied), its copy hashed once more and
//     loaded at once; then the JS is written there from the bytes that were
//     hashed, and imported with Node handed those same bytes
//     (module.registerHooks), not what's on disk; then the copy is removed.
//
// A file that doesn't match means something changed Frida's files: it isn't
// loaded, and (when installing is allowed) Frida is installed again.
// What's left: something running as the person that watches the temp folder,
// finds the new private folder (its name is random, made after the check
// starts) and replaces the native part's copy in the moment between its
// second hash and dlopen (no JS runs in between: well under a millisecond).
// The JS that runs is the checked bytes themselves. What's still read from
// the copy is the package.json files Node resolves with, from their copy to
// the import (a few tens of milliseconds), and whatever they point to must be
// one of the checked files, in the copy. On a Node before 22.15 (no
// registerHooks) the JS itself is read from the copy, over those same tens of
// milliseconds. The cost: each process's first load copies and hashes about
// 130 MB, and macOS checks the new copy's native code before it runs it
// (about 1.5 s on an M-series Mac, once per process).
//
// One install at a time: callers in this process share one promise, and other
// processes wait on <MORSE_HOME>/modules/.frida-lock (see withLock). Even if
// two installs ever ran at once, each builds its own folder and only a
// complete one is renamed into place.
//
// Where Frida is looked for, in order: Morse's own node_modules (a
// development checkout only, where it's a devDependency), then the installed
// folder, then it's installed.

import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import Module, { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createGunzip } from "node:zlib";
import { paths } from "../../shared/paths.js";
import { npmCommand } from "../../shared/npm.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
// Morse's own folder: a checkout of the repository, or the app's resources.
export const ROOT = path.join(HERE, "..", "..", "..");
export const PINS = path.join(ROOT, "app", "ondemand", "frida");
export const PLATFORM = `${process.platform}-${process.arch}`;
const BINDING = "build/frida_binding.node";
const BINDING_PATH = `node_modules/frida/${BINDING}`;
// What npm writes beside the packages. Removed after `npm ci`; never loaded.
const NPM_EXTRAS = ["node_modules/.package-lock.json", "node_modules/.bin"];
// The private copies loads are made from: <tmp>/morse-frida-load-XXXXXX.
const COPY_PREFIX = "morse-frida-load-";
const MAX_FILES = 20_000;
const HEX = /^[0-9a-f]{64}$/;

// What the person reads when Frida can't be had (docs/WRITING.md).
export const MESSAGES = {
  offline: "Morse couldn't download Frida, which it needs to change this app's own program. Check your internet connection, then try again.",
  mismatch: "The Frida download didn't match what Morse expected, so Morse didn't use it. Nothing was changed. Try again later.",
  noNpm: "Morse can't download Frida on this computer: the Node.js running Morse has no npm beside it. Reinstall Morse, then try again.",
  platform: (key) => `Frida isn't available for this computer (${key}), so Morse can't change this app's own program. Morse can still use the app's buttons and menus.`,
  failed: (why) => `Morse couldn't set up Frida (${why}). Try again.`,
  changed: "Frida's files on this computer were changed after Morse downloaded them, so Morse didn't use them. Try again, and Morse will download them again.",
  redownload: "Frida's files on this computer were changed, so Morse is downloading them again. It's about 50 MB.",
};

class FridaError extends Error {
  constructor(message, code, cause) { super(message); this.code = code; if (cause) this.cause = cause; }
}
// Frida's installed files aren't the ones files.json lists. detail: which, for the log.
const changed = (detail) => Object.assign(new FridaError(MESSAGES.changed, "changed"), { detail });

const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

// A relative path files.json may name: "/"-separated, no empty, ".", ".."
// or backslash parts.
const safeRel = (rel) => typeof rel === "string" && rel.length > 0 && rel.split("/").every((s) => s && s !== "." && s !== ".." && !/[\\\0:]/.test(s));

// The pins for this platform: { version, manifest, lock, binding, files, stamp }.
//   binding  the archive to download ({ url, sha256, size }), or null when
//            Frida has no build for this platform
//   files    Map of every file an install holds ("node_modules/x/y.js") to its SHA-256
//   stamp    changes whenever any pin does, so an install from older pins is redone
export function readPins(dir = PINS, key = PLATFORM) {
  const manifest = fs.readFileSync(path.join(dir, "package.json"));
  const lock = fs.readFileSync(path.join(dir, "package-lock.json"));
  const pins = JSON.parse(fs.readFileSync(path.join(dir, "binding.json"), "utf8"));
  const listed = fs.readFileSync(path.join(dir, "files.json"));
  const list = JSON.parse(listed.toString("utf8"));
  const bad = (what) => new Error(`app/ondemand/frida/${what}`);
  const binding = pins.files?.[key] || null;
  if (binding && (!/^https:\/\//.test(binding.url) || !HEX.test(binding.sha256))) throw bad(`binding.json has a bad entry for ${key}`);
  if (list.frida !== pins.frida) throw bad(`files.json is for frida ${list.frida}, binding.json for ${pins.frida}`);
  const files = new Map([["package.json", sha256(manifest)], ["package-lock.json", sha256(lock)]]);
  for (const [pkg, entry] of Object.entries(list.packages || {})) {
    if (!safeRel(pkg) || !pkg.startsWith("node_modules/")) throw bad(`files.json names a bad package folder: ${pkg}`);
    for (const [rel, hash] of Object.entries(entry.files || {})) {
      if (!safeRel(rel) || !HEX.test(hash)) throw bad(`files.json has a bad entry in ${pkg}: ${rel}`);
      files.set(`${pkg}/${rel}`, hash);
    }
  }
  if (!files.has("node_modules/frida/package.json")) throw bad("files.json doesn't list frida itself");
  const native = list.bindings?.[key] || null;
  if (binding) {
    if (!native || !HEX.test(native.sha256)) throw bad(`files.json has no SHA-256 for ${key}'s native part`);
    files.set(BINDING_PATH, native.sha256);
  }
  return { version: pins.frida, manifest, lock, binding, files, stamp: sha256(Buffer.concat([manifest, lock, Buffer.from(JSON.stringify(binding)), listed])) };
}

export const installDir = (home = paths.home) => path.join(home, "modules", "frida");

// Has an install of these pins finished in `dir`? Says nothing about whether
// its files are still the right ones: loads check that (checkTree).
export function isInstalled(dir, stamp) {
  try {
    return fs.readFileSync(path.join(dir, ".ok"), "utf8").trim() === stamp && fs.statSync(path.join(dir, ...BINDING_PATH.split("/"))).size > 0;
  } catch { return false; }
}

const inside = (dir, file) => { const rel = path.relative(dir, file); return !!rel && !rel.startsWith("..") && !path.isAbsolute(rel); };

// frida from Morse's own node_modules, or null. Resolve only.
// - Only in a development checkout (a folder with .git). A packaged Morse
//   has no .git, so it never loads a frida it didn't install and check
//   itself, wherever one turns up.
// - Only root/node_modules/frida itself. Resolving "frida" walks up past
//   the folder when it isn't there: from Morse.app/Contents/Resources/app
//   that reaches /Applications/node_modules, which any admin can write to.
// - Only a copy with its native part: npm 12 skips install scripts it wasn't
//   told to run, which leaves frida without it.
export function bundled(root = ROOT) {
  let real;
  try { real = fs.realpathSync(root); } catch { return null; }
  if (!fs.existsSync(path.join(real, ".git"))) return null;
  const pkg = path.join(real, "node_modules", "frida");
  let entry;
  try { entry = createRequire(path.join(real, "package.json")).resolve("frida"); } catch { return null; }
  if (!inside(pkg, entry)) return null;
  try { return fs.statSync(path.join(pkg, BINDING)).size > 0 ? entry : null; } catch { return null; }
}

// Where Frida stands, without loading or installing it:
// "bundled" | "installed" | "downloadable" | { unavailable: message }.
export function fridaStatus({ home = paths.home, pinsDir = PINS, key = PLATFORM, execPath = process.execPath, useBundled = true, root = ROOT } = {}) {
  if (useBundled && bundled(root)) return "bundled";
  let pins;
  try { pins = readPins(pinsDir, key); } catch { return { unavailable: MESSAGES.failed("its pins are missing from this copy of Morse") }; }
  if (isInstalled(installDir(home), pins.stamp)) return "installed";
  if (!pins.binding) return { unavailable: MESSAGES.platform(key) };
  if (!npmCommand("npm", [], { execPath })) return { unavailable: MESSAGES.noNpm };
  return "downloadable";
}

const loaded = new Map();    // dir -> the frida module
const inflight = new Map();  // dir -> the install-and-load promise

// The frida module, installing it first if needed. Throws an Error whose
// message is for the person (MESSAGES) when it can't.
//   install: false   load it only if it's already there (throws otherwise)
//   progress(line)   told when a download starts (the session can show it)
//   useBundled       look in Morse's own node_modules first (tests turn it off)
//   root             Morse's own folder, for that (tests)
//   loadNative(file) loads the checked copy of the native part (tests stand in for it)
//   removeDir(dir)   deletes a folder (tests make it fail, as Windows can)
export async function ensureFrida({ home = paths.home, pinsDir = PINS, key = PLATFORM, execPath = process.execPath, install: allowInstall = true, fetchImpl = fetch, runNpm = defaultRunNpm, progress = () => {}, log = defaultLog, lockOpts = {}, useBundled = true, root = ROOT, loadNative = defaultLoadNative, removeDir = defaultRemoveDir } = {}) {
  if (useBundled) {
    const entry = bundled(root);
    if (entry) return import(pathToFileURL(entry).href).then((m) => m.default ?? m);
  }
  const dir = installDir(home);
  if (loaded.has(dir)) return loaded.get(dir);
  if (!inflight.has(dir)) {
    const p = (async () => {
      let pins;
      try { pins = readPins(pinsDir, key); }
      catch (e) { throw new FridaError(MESSAGES.failed("its pins are missing from this copy of Morse"), "pins", e); }
      const load = async () => { const mod = await loadChecked(dir, pins, { loadNative, log }); loaded.set(dir, mod); return mod; };
      let wasChanged = null;
      if (isInstalled(dir, pins.stamp)) {
        try { return await load(); }
        catch (e) {
          if (e.code !== "changed") throw e;
          wasChanged = e;
          log(`not loading ${dir}: ${e.detail}`);
        }
      }
      if (!allowInstall) throw wasChanged ?? new FridaError(MESSAGES.failed("it isn't installed"), "not-installed");
      if (!pins.binding) throw new FridaError(MESSAGES.platform(key), "platform");
      await withLock(path.join(path.dirname(dir), ".frida-lock"), async () => {
        // Another process may have installed it while this one waited.
        if (isInstalled(dir, pins.stamp) && (await treeIsIntact(dir, pins))) return;
        progress(wasChanged ? MESSAGES.redownload : "Downloading Frida, once. It's about 50 MB.");
        await install({ dir, pins, execPath, fetchImpl, runNpm, log, removeDir });
      }, lockOpts);
      return await load();
    })();
    inflight.set(dir, p);
    p.finally(() => { if (inflight.get(dir) === p) inflight.delete(dir); }).catch(() => {});
  }
  return inflight.get(dir);
}

function defaultLog(m) { process.stderr.write(`[frida] ${m}\n`); }
// dlopen the native part and put it in require's cache, where frida's
// `bindings` finds it (a require of the same path returns it). Not require()
// itself: that looks for the package.json around the file, and Node would
// remember it as missing (the JS is written after).
function defaultLoadNative(file) {
  const m = new Module(file);
  m.filename = file;
  process.dlopen(m, file);
  m.loaded = true;
  createRequire(file).cache[file] = m;
}
function defaultRemoveDir(dir) { return fsp.rm(dir, { recursive: true, force: true }); }

// ---------------------------------------------------------------------------
// Checking the installed files

// Every file under `dir`, as "/"-separated paths. Anything that isn't a plain
// file or a folder (a link, a pipe) is refused, and so is a tree too big to be
// an install.
async function listTree(dir) {
  const out = [];
  const walk = async (abs, rel) => {
    for (const d of await fsp.readdir(abs, { withFileTypes: true })) {
      const r = rel ? `${rel}/${d.name}` : d.name;
      if (d.isDirectory()) await walk(path.join(abs, d.name), r);
      else if (d.isFile()) out.push(r);
      else throw changed(`${r} isn't a plain file`);
      if (out.length > MAX_FILES) throw changed(`there are more than ${MAX_FILES} files`);
    }
  };
  await walk(dir, "");
  return out;
}

// The SHA-256 of `src`, read once; with `dest`, the same bytes are written
// there as they're hashed (a new file: never one that's already there).
// With `keep`, the bytes are returned too: { hash, bytes }.
async function hashCopy(src, dest = null, keep = false) {
  let fh;
  try { fh = await fsp.open(src, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0)); }
  catch (e) { if (e.code === "ELOOP" || e.code === "ENOENT") throw changed(`${src} can't be read (${e.code})`); throw e; }
  try {
    if (!(await fh.stat()).isFile()) throw changed(`${src} isn't a plain file`);
    let out = null;
    if (dest) {
      await fsp.mkdir(path.dirname(dest), { recursive: true, mode: 0o700 });
      out = await fsp.open(dest, "wx", 0o600);
    }
    const hash = createHash("sha256");
    const kept = [];
    const buf = Buffer.allocUnsafe(1 << 20);
    try {
      for (;;) {
        const { bytesRead } = await fh.read(buf, 0, buf.length, null);
        if (!bytesRead) break;
        const chunk = buf.subarray(0, bytesRead);
        hash.update(chunk);
        if (keep) kept.push(Buffer.from(chunk));
        if (out) await out.write(chunk);
      }
    } finally { await out?.close(); }
    return keep ? { hash: hash.digest("hex"), bytes: Buffer.concat(kept) } : hash.digest("hex");
  } finally { await fh.close(); }
}

// The files in `dir` (but .ok), after checking they're exactly the ones the
// pins list: nothing added, nothing missing, no link. Throws changed(...).
async function expectedFiles(dir, pins) {
  const found = (await listTree(dir)).filter((rel) => rel !== ".ok");
  for (const rel of found) if (!pins.files.has(rel)) throw changed(`${rel} isn't one of Frida's files`);
  if (found.length !== pins.files.size) {
    const have = new Set(found);
    throw changed(`${[...pins.files.keys()].find((rel) => !have.has(rel))} is missing`);
  }
  return found;
}

// Hashes each of `files` (paths relative to `dir`) against the pins; with
// copyTo, copies each there from the very bytes that were hashed; with keep
// (a Map), keeps those bytes instead, by path.
async function checkFiles(dir, pins, files, copyTo = null, keep = null) {
  for (const rel of files) {
    const parts = rel.split("/");
    const got = await hashCopy(path.join(dir, ...parts), copyTo && path.join(copyTo, ...parts), !!keep);
    if ((keep ? got.hash : got) !== pins.files.get(rel)) throw changed(`${rel} has changed`);
    if (keep) keep.set(rel, got.bytes);
  }
}

// Throws changed(...) unless `dir` holds exactly the files the pins list
// (and .ok), each with its SHA-256.
async function checkTree(dir, pins) {
  await checkFiles(dir, pins, await expectedFiles(dir, pins));
}

async function treeIsIntact(dir, pins) {
  try { await checkTree(dir, pins); return true; }
  catch (e) { if (e.code === "changed") return false; throw e; }
}

// Load frida from a checked private copy of `dir` (see the top of this file):
//   1. the folder holds exactly the pinned files, and every file but the
//      native part matches its hash (their bytes are kept);
//   2. the native part is copied (hashed as it's copied), its copy hashed
//      again, and loaded at once: nothing is loaded before every file checks;
//   3. the kept bytes are written to the copy and frida is imported from it at
//      once. While it's imported, Node is handed the kept bytes of each file
//      it loads from the copy (module.registerHooks), never what's on disk,
//      and a module there may import only another one there (or Node's own).
async function loadChecked(dir, pins, { loadNative, log }) {
  const tmp = fs.realpathSync(os.tmpdir());
  await sweepCopies(tmp, log);
  const copy = await fsp.mkdtemp(path.join(tmp, COPY_PREFIX));
  const fail = (e) => {
    if (e.code === "changed") return e;
    log(`couldn't copy ${dir} to ${copy}: ${e.stack || e.message}`);
    return new FridaError(MESSAGES.failed(e.code || "an error"), "copy", e);
  };
  try {
    await fsp.chmod(copy, 0o700);
    const kept = new Map();
    try {
      const files = await expectedFiles(dir, pins);
      await checkFiles(dir, pins, files.filter((rel) => rel !== BINDING_PATH), null, kept);
      await checkFiles(dir, pins, [BINDING_PATH], copy);
    } catch (e) { throw fail(e); }
    const native = path.join(copy, ...BINDING_PATH.split("/"));
    if ((await hashCopy(native)) !== pins.files.get(BINDING_PATH)) throw changed("the copy of the native part changed before it was loaded");
    try { loadNative(native); }
    catch (e) { log(`loading ${native}: ${e.message}`); throw new FridaError(MESSAGES.failed("its native part didn't load"), "dlopen", e); }

    const served = new Map();
    try {
      for (const [rel, bytes] of kept) {
        const dest = path.join(copy, ...rel.split("/"));
        await fsp.mkdir(path.dirname(dest), { recursive: true, mode: 0o700 });
        await fsp.writeFile(dest, bytes, { flag: "wx", mode: 0o600 });
        served.set(pathToFileURL(dest).href, bytes);
      }
    } catch (e) { throw fail(e); }
    const pkg = path.join(copy, "node_modules", "frida");
    const entry = createRequire(path.join(copy, "package.json")).resolve("frida");
    if (!inside(pkg, entry)) throw changed(`frida's entry point is outside its folder: ${entry}`);
    const hooks = serveFrom(pathToFileURL(copy).href + "/", served);
    try {
      const mod = await import(pathToFileURL(entry).href);
      return mod.default ?? mod;
    } finally { hooks?.deregister?.(); }
  } finally {
    // On Windows the loaded native part can't be deleted until Morse quits:
    // what's left is swept by a later load.
    await fsp.rm(copy, { recursive: true, force: true }).catch((e) => log(`left ${copy} (${e.code}); a later load removes it`));
  }
}

// While frida is imported: each module Node loads from the copy (`base`, a
// file URL ending in /) gets the bytes that were checked (`kept`) instead of
// what's on disk, a file there that wasn't checked isn't loaded, and a module
// there can't import a file outside it. The native part was loaded already:
// Node finds it in its cache. Returns the hooks (deregister() when done), or
// null on a Node without module.registerHooks (before 22.15), where the
// import reads the copy it just checked.
export function serveFrom(base, kept) {
  if (typeof Module.registerHooks !== "function") return null;
  return Module.registerHooks({
    resolve(specifier, context, nextResolve) {
      const r = nextResolve(specifier, context);
      if (!context.parentURL?.startsWith(base) || !r.url.startsWith("file:")) return r;
      if (!r.url.startsWith(base)) throw changed(`${context.parentURL} imports ${r.url}, outside Frida's files`);
      // A package by name is that package: a package.json changed to point
      // one name at another package's files isn't followed.
      const name = /^(@[^/]+\/[^/]+|[^./][^/:]*)/.exec(specifier)?.[1];
      if (name && !Module.isBuiltin(specifier) && !r.url.includes(`/node_modules/${name}/`)) throw changed(`${specifier} resolved to ${r.url}`);
      return r;
    },
    load(url, context, nextLoad) {
      if (!url.startsWith(base) || url.endsWith(".node")) return nextLoad(url, context);
      const source = kept.get(url);
      if (!source) throw changed(`${url} wasn't checked`);
      const r = nextLoad(url, context);
      return { format: r.format, source, shortCircuit: true };
    },
  });
}

// Private copies older than 10 minutes, left by a crash or by Windows.
async function sweepCopies(tmp, log) {
  let names = [];
  try { names = await fsp.readdir(tmp); } catch { return; }
  for (const name of names) {
    if (!name.startsWith(COPY_PREFIX)) continue;
    const abs = path.join(tmp, name);
    try {
      const st = await fsp.lstat(abs);
      if (st.isDirectory() && Date.now() - st.mtimeMs > 10 * 60_000) await fsp.rm(abs, { recursive: true, force: true });
    } catch (e) { if (e.code !== "ENOENT") log(`couldn't remove ${abs} (${e.code})`); }
  }
}

// ---------------------------------------------------------------------------
// The install

async function install({ dir, pins, execPath, fetchImpl, runNpm, log, removeDir }) {
  const parent = path.dirname(dir);
  await fsp.mkdir(parent, { recursive: true, mode: 0o700 });
  // Leftovers of an install that stopped half way (this process holds the
  // lock). Best effort: Windows may still hold a file in one.
  for (const name of await fsp.readdir(parent)) {
    if (/^\.frida-(tmp|old)-/.test(name)) await Promise.resolve(removeDir(path.join(parent, name))).catch((e) => log(`couldn't remove ${name} (${e.code}); trying again next install`));
  }
  const tmp = path.join(parent, `.frida-tmp-${randomBytes(6).toString("hex")}`);
  try {
    await fsp.mkdir(tmp, { mode: 0o700 });
    await fsp.writeFile(path.join(tmp, "package.json"), pins.manifest);
    await fsp.writeFile(path.join(tmp, "package-lock.json"), pins.lock);
    log(`installing frida ${pins.version} into ${dir}`);

    const npm = npmCommand("npm", ["ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund", "--no-update-notifier", "--loglevel=error"], { execPath });
    if (!npm) throw new FridaError(MESSAGES.noNpm, "no-npm");
    try { await runNpm(npm.command, npm.args, { cwd: tmp }); }
    catch (e) {
      log(`npm ci failed: ${e.message}`);
      throw new FridaError(/ENOTFOUND|EAI_AGAIN|ECONNRESET|ETIMEDOUT|ECONNREFUSED|network/i.test(e.message) ? MESSAGES.offline : MESSAGES.failed("npm couldn't install it"), "npm", e);
    }
    for (const extra of NPM_EXTRAS) await fsp.rm(path.join(tmp, ...extra.split("/")), { recursive: true, force: true });
    const pkgDir = path.join(tmp, "node_modules", "frida");
    const got = JSON.parse(await fsp.readFile(path.join(pkgDir, "package.json"), "utf8")).version;
    if (got !== pins.version) throw new FridaError(MESSAGES.mismatch, "version");

    const archive = path.join(tmp, "binding.tar.gz");
    await download(pins.binding, archive, fetchImpl, log);
    await extractOne(archive, BINDING, path.join(pkgDir, BINDING));
    await fsp.rm(archive, { force: true });
    // Exactly the files files.json lists, before anything is moved into place.
    try { await checkTree(tmp, pins); }
    catch (e) {
      if (e.code !== "changed") throw e;
      log(`the install doesn't match files.json: ${e.detail}`);
      throw new FridaError(MESSAGES.mismatch, "files", e);
    }
    await fsp.writeFile(path.join(tmp, ".ok"), pins.stamp + "\n");

    // Into place. A folder already there (older pins, a half install, changed
    // files) is moved aside first.
    let old = null;
    if (fs.existsSync(dir)) {
      old = path.join(parent, `.frida-old-${randomBytes(6).toString("hex")}`);
      await fsp.rename(dir, old);
    }
    try { await fsp.rename(tmp, dir); }
    catch (e) {
      if (!isInstalled(dir, pins.stamp)) throw e; // another install got there first, finished
    }
    log(`frida ${pins.version} is installed`);
    // The install is done whatever happens here: on Windows the old folder
    // can still be in use, and the next install removes it.
    if (old) await Promise.resolve(removeDir(old)).catch((e) => log(`couldn't remove ${path.basename(old)} (${e.code}); the next install removes it`));
  } catch (e) {
    await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
    if (e instanceof FridaError) throw e;
    log(`install failed: ${e.stack || e.message}`);
    throw new FridaError(MESSAGES.failed(e.code || "an error"), "install", e);
  }
}

// `npm ci` with the Node running Morse. No shell; npm's output goes to the log.
function defaultRunNpm(command, args, { cwd }) {
  const env = { ...process.env, npm_config_update_notifier: "false", npm_config_fund: "false", npm_config_audit: "false" };
  for (const k of Object.keys(env)) if (/^npm_config_(ignore_scripts|global|prefix|production|omit|include|dry_run)$/i.test(k)) delete env[k];
  return new Promise((resolve, reject) => {
    execFile(command, args, { cwd, env, timeout: 10 * 60_000, maxBuffer: 16 << 20, windowsHide: true }, (err, stdout, stderr) => {
      if (err) reject(new Error(`${err.code ?? err.signal ?? "failed"}: ${String(stderr || stdout || err.message).trim().split("\n").slice(-6).join(" | ")}`));
      else resolve();
    });
  });
}

// Download `pin.url` to `file`, following only https redirects, and refuse it
// unless its SHA-256 (and size, when pinned) match.
async function download(pin, file, fetchImpl, log) {
  let url = pin.url;
  let res;
  try {
    for (let hop = 0; ; hop++) {
      if (!url.startsWith("https://")) throw new FridaError(MESSAGES.mismatch, "not-https");
      res = await fetchImpl(url, { redirect: "manual", signal: AbortSignal.timeout(10 * 60_000) });
      if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
        if (hop >= 5) throw new FridaError(MESSAGES.offline, "redirects");
        url = new URL(res.headers.get("location"), url).href;
        continue;
      }
      break;
    }
  } catch (e) {
    if (e instanceof FridaError) throw e;
    log(`download failed: ${e.message}`);
    throw new FridaError(MESSAGES.offline, "network", e);
  }
  if (!res.ok || !res.body) { log(`download: HTTP ${res.status} from ${url}`); throw new FridaError(MESSAGES.offline, "http"); }
  const hash = createHash("sha256");
  let size = 0;
  const out = await fsp.open(file, "w");
  try {
    for await (const chunk of res.body) {
      hash.update(chunk);
      size += chunk.length;
      if (pin.size && size > pin.size) throw new FridaError(MESSAGES.mismatch, "size");
      await out.write(chunk);
    }
  } catch (e) {
    if (e instanceof FridaError) throw e;
    log(`download stopped: ${e.message}`);
    throw new FridaError(MESSAGES.offline, "network", e);
  } finally { await out.close(); }
  const got = hash.digest("hex");
  if (got !== pin.sha256 || (pin.size && size !== pin.size)) {
    log(`download: ${url} has sha256 ${got} (${size} bytes), expected ${pin.sha256}`);
    throw new FridaError(MESSAGES.mismatch, "sha256");
  }
}

// Reads a .tar.gz entry by entry. visit({ name, type, size }, stop) is called
// for each one ("0" a file, "5" a folder, "2" a link, ...; pax and GNU long
// names already applied); when it returns a function, the entry's bytes are
// passed to it chunk by chunk (awaited). stop() ends the walk after this
// entry. Nothing here writes a file: names in the archive choose nothing.
export async function walkTar(archive, visit) {
  const it = fs.createReadStream(archive).pipe(createGunzip())[Symbol.asyncIterator]();
  let buf = Buffer.alloc(0);
  let ended = false;
  const fill = async (n) => {
    while (buf.length < n && !ended) {
      const r = await it.next();
      if (r.done) ended = true; else buf = buf.length ? Buffer.concat([buf, r.value]) : r.value;
    }
    return buf.length >= n;
  };
  const take = async (n, sink) => {
    while (n > 0) {
      if (!buf.length && !(await fill(1))) throw new Error("the archive ends early");
      const part = buf.subarray(0, Math.min(n, buf.length));
      buf = buf.subarray(part.length);
      n -= part.length;
      if (sink) await sink(part);
    }
  };
  const text = (b) => { const s = b.toString("utf8"); const z = s.indexOf("\0"); return z < 0 ? s : s.slice(0, z); };
  const octal = (b) => {
    if (b[0] & 0x80) { let v = 0; for (let i = 1; i < b.length; i++) v = v * 256 + b[i]; return v; } // base-256
    const s = text(b).trim();
    if (s && !/^[0-7]+$/.test(s)) throw new Error("the archive has a bad header");
    return s ? parseInt(s, 8) : 0;
  };
  const norm = (n) => n.replace(/^(\.\/)+/, "");
  let longName = null;
  let paxPath = null;
  let stopped = false;
  try {
    while (!stopped && (await fill(512))) {
      const h = buf.subarray(0, 512);
      buf = buf.subarray(512);
      if (h.every((b) => b === 0)) break;
      let sum = 0, signed = 0;
      for (let i = 0; i < 512; i++) { const b = i >= 148 && i < 156 ? 32 : h[i]; sum += b; signed += b > 127 ? b - 256 : b; }
      const stored = octal(h.subarray(148, 156));
      if (sum !== stored && signed !== stored) throw new Error("the archive has a bad header");
      const size = octal(h.subarray(124, 136));
      const type = h[156] === 0 ? "0" : String.fromCharCode(h[156]);
      const ustar = text(h.subarray(257, 263)).startsWith("ustar");
      const name = (ustar && text(h.subarray(345, 500)) ? `${text(h.subarray(345, 500))}/` : "") + text(h.subarray(0, 100));
      const pad = (512 - (size % 512)) % 512;
      if (type === "x" || type === "L" || type === "g" || type === "K") {
        if (size > 1 << 20) throw new Error("the archive has a bad header");
        const chunks = [];
        await take(size, (c) => { chunks.push(Buffer.from(c)); });
        const body = Buffer.concat(chunks).toString("utf8");
        if (type === "L") longName = text(Buffer.from(body));
        else if (type === "x") { const m = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(body); if (m) paxPath = m[1]; }
        await take(pad);
        continue;
      }
      const full = norm(paxPath ?? longName ?? name);
      paxPath = longName = null;
      const sink = await visit({ name: full, type, size }, () => { stopped = true; });
      await take(size, typeof sink === "function" ? sink : null);
      await take(pad);
    }
  } finally {
    it.return?.();
  }
}

// Copy one regular file, `want`, out of a .tar.gz to `dest`. Every other
// entry is skipped; names in the archive never choose where anything is written.
export async function extractOne(archive, want, dest) {
  let out = null;
  let tmp = null;
  try {
    await walkTar(archive, async (e, stop) => {
      if (out || e.type !== "0" || e.name !== want) return null;
      await fsp.mkdir(path.dirname(dest), { recursive: true });
      tmp = `${dest}.part`;
      out = await fsp.open(tmp, "w", 0o755);
      stop();
      return (c) => out.write(c);
    });
  } finally { await out?.close(); }
  if (!out) throw new Error(`the archive has no ${want}`);
  await fsp.rename(tmp, dest);
}

// ---------------------------------------------------------------------------
// One install at a time, across processes

const alive = (pid) => {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; }
};

// Run fn while holding the lock `lockDir`. Waits (up to `waitMs`) while
// another live process holds it; takes over from one whose process is gone
// or whose entry hasn't been touched for `staleMs`.
//
// The lock is a folder; its holder is the one process whose entry
// (<lockDir>/<pid>-<random>, touched every beatMs) is the only one in it.
// Taking it: mkdir the folder (only one process can), write an entry, then
// read the folder back: alone in it, it holds the lock; otherwise it takes
// its entry out and tries again later. Every step is one the file system
// does atomically, and none can remove another holder's entry by mistake:
//   - an entry is removed only by unlinking its own unique name, so a stale
//     one is removed once (by its holder or one other process), never a
//     newer holder's in its place;
//   - the folder is removed only with rmdir, which fails while it holds any
//     entry, so it can't take a live holder's entry with it.
// Two holders at once would need both to see only their own entry after
// both were written, and whichever wrote second sees the first's.
// A holder that's alive but stuck for staleMs is taken over: that's what
// staleMs is for, and why the install itself never relies on the lock alone.
export async function withLock(lockDir, fn, { waitMs = 20 * 60_000, staleMs = 60_000, pollMs = 250, beatMs = 5_000 } = {}) {
  await fsp.mkdir(path.dirname(lockDir), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + waitMs;
  const id = `${process.pid}-${randomBytes(6).toString("hex")}`;
  const mine = path.join(lockDir, id);
  const me = JSON.stringify({ pid: process.pid, at: Date.now(), id });
  const emptyMs = Math.min(staleMs, 5_000); // an empty folder older than this was left by a crash
  const ignore = () => {};

  // A folder that's being removed as this process reaches it: macOS says
  // EINVAL, Windows EPERM or EACCES (a folder pending delete). Try again later.
  const racing = (e) => e.code === "ENOENT" || e.code === "EINVAL" || (process.platform === "win32" && /^(EPERM|EACCES|EBUSY)$/.test(e.code));
  const take = async () => {
    try { await fsp.mkdir(lockDir, { mode: 0o700 }); }
    catch (e) { if (e.code === "EEXIST" || racing(e)) return false; throw e; }
    try { await fsp.writeFile(mine, me, { flag: "wx" }); }
    catch (e) { if (racing(e)) return false; throw e; } // the empty folder was cleared meanwhile
    const there = await fsp.readdir(lockDir).catch(() => []);
    if (there.length === 1 && there[0] === id) return true;
    await fsp.unlink(mine).catch(ignore);
    await fsp.rmdir(lockDir).catch(ignore);
    return false;
  };

  const clearStale = async () => {
    let names;
    try { names = await fsp.readdir(lockDir); }
    catch (e) { if (e.code === "ENOENT") return; throw e; }
    const now = Date.now();
    if (!names.length) {
      try { if (now - (await fsp.stat(lockDir)).mtimeMs > emptyMs) await fsp.rmdir(lockDir); } catch { /* taken meanwhile */ }
      return;
    }
    for (const name of names) {
      const entry = path.join(lockDir, name);
      let holder = null, mtime;
      try { mtime = (await fsp.stat(entry)).mtimeMs; } catch { continue; }
      try { holder = JSON.parse(await fsp.readFile(entry, "utf8")); } catch { /* still being written, or junk */ }
      const stale = holder && Number.isInteger(holder.pid)
        ? !alive(holder.pid) || now - mtime > staleMs
        : now - mtime > emptyMs;
      if (stale) await fsp.unlink(entry).catch(ignore);
    }
    await fsp.rmdir(lockDir).catch(ignore); // only if that left it empty
  };

  for (;;) {
    if (await take()) break;
    await clearStale();
    if (Date.now() > deadline) throw new FridaError(MESSAGES.failed("another install of it didn't finish"), "lock-timeout");
    await new Promise((r) => setTimeout(r, pollMs + Math.floor(Math.random() * pollMs)));
  }
  const beat = setInterval(() => { const t = new Date(); fs.utimes(mine, t, t, ignore); }, beatMs);
  beat.unref?.();
  try { return await fn(); }
  finally {
    clearInterval(beat);
    // Unlinking its own entry fails only if it was taken over: then the
    // folder is someone else's now, and is left alone.
    try { await fsp.unlink(mine); await fsp.rmdir(lockDir).catch(ignore); } catch { /* taken over */ }
  }
}
