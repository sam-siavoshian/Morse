// Frida downloaded the first time the native adapter needs it
// (src/adapters/native/frida.js): from nothing to a loaded module, one install
// at a time (in one process and across processes), an install that stopped
// half way is redone, every way it can fail ends in a plain message with
// nothing half-installed left in use, and nothing but the exact files Morse
// pinned is ever loaded: checked before every load, from a private copy.
import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Module from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";
import { bundled, ensureFrida, extractOne, fridaStatus, installDir, isInstalled, MESSAGES, PINS, readPins, serveFrom, walkTar, withLock } from "../../src/adapters/native/frida.js";
import { tarballFiles } from "../../app/scripts/frida-pins.mjs";
import { archive, BINDING_BYTES, fakeFetch, fakeNative, fakeNpm, fakeTree, makePins, makeRuntime, pax, sha256, tar } from "./helpers/frida-fakes.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CHILD = path.join(HERE, "helpers", "frida-install-child.mjs");
const LOCK_CHILD = path.join(HERE, "helpers", "lock-child.mjs");
const POSIX = process.platform !== "win32";

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "morse-frida-test-"));
  const home = path.join(root, "home");
  const pinsDir = makePins(path.join(root, "pins"));
  const execPath = makeRuntime(path.join(root, "node"));
  return { root, home, pinsDir, execPath, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

const opts = (s, extra = {}) => ({ home: s.home, pinsDir: s.pinsDir, execPath: s.execPath, useBundled: false, log: () => {}, loadNative: fakeNative(), lockOpts: { pollMs: 20, beatMs: 50 }, ...extra });
const leftovers = (home) => fs.readdirSync(path.join(home, "modules")).filter((n) => n !== "frida");

// Each test has its own folders (its own home, pins and runtime) and child processes; installs in this process are
// kept apart by folder (frida.js inflight, loaded): they run at the same time.
describe("Frida, downloaded when first needed", { concurrency: true }, () => {
  test("from nothing: npm ci from the pinned lock, the checked native part, then it loads", async () => {
    const s = setup();
    try {
      assert.equal(fridaStatus(opts(s)), "downloadable");
      const runNpm = fakeNpm();
      const fetchImpl = fakeFetch();
      const lines = [];
      const loadNative = fakeNative();
      const mod = await ensureFrida(opts(s, { runNpm, fetchImpl, loadNative, progress: (l) => lines.push(l) }));
      assert.equal(mod.binding, BINDING_BYTES.toString(), "the native part from the download is where frida looks for it");
      // Loaded from a private copy, never from the install folder, and the copy is gone after.
      const from = fileURLToPath(mod.loadedFrom);
      const copy = from.slice(0, from.indexOf(`${path.sep}node_modules${path.sep}`));
      assert.equal(path.dirname(copy), fs.realpathSync(os.tmpdir()));
      assert.match(path.basename(copy), /^morse-frida-load-/);
      assert.equal(loadNative.calls.length, 1);
      assert.equal(loadNative.calls[0].file, path.join(copy, "node_modules", "frida", "build", "frida_binding.node"), "the checked copy of the native part is what's loaded");
      assert.deepEqual(loadNative.calls[0].bytes, BINDING_BYTES);
      if (POSIX) assert.ok(!fs.existsSync(copy), "the copy is removed after the load");
      assert.equal(runNpm.calls.length, 1);
      const { command, args } = runNpm.calls[0];
      assert.equal(command, s.execPath, "npm runs with this Node, no shell");
      assert.deepEqual(args.slice(0, 4), [path.join(s.root, "node", "lib", "node_modules", "npm", "bin", "npm-cli.js"), "ci", "--omit=dev", "--ignore-scripts"]);
      assert.equal(fetchImpl.calls.length, 1);
      assert.equal(fetchImpl.calls[0].url, "https://downloads.example/frida-binding.tar.gz");
      assert.equal(fetchImpl.calls[0].opts.redirect, "manual", "redirects are followed by hand, https only");
      assert.deepEqual(lines, ["Downloading Frida, once. It's about 50 MB."]);
      const dir = installDir(s.home);
      assert.ok(isInstalled(dir, readPins(s.pinsDir).stamp));
      assert.ok(!fs.existsSync(path.join(s.root, "escaped.node")) && !fs.existsSync(path.join(s.home, "escaped.node")), "an archive entry can't choose where it's written");
      assert.deepEqual(leftovers(s.home), [], "no lock, no temporary folder");
      assert.ok(!fs.existsSync(path.join(dir, "node_modules", ".package-lock.json")) && !fs.existsSync(path.join(dir, "node_modules", ".bin")), "npm's own extras are taken out");
      assert.equal(fridaStatus(opts(s)), "installed");
    } finally { s.cleanup(); }
  });

  test("callers in one process share one install", async () => {
    const s = setup();
    try {
      const runNpm = fakeNpm({ delayMs: 100 });
      const fetchImpl = fakeFetch();
      const mods = await Promise.all(Array.from({ length: 6 }, () => ensureFrida(opts(s, { runNpm, fetchImpl }))));
      assert.equal(runNpm.calls.length, 1);
      assert.equal(fetchImpl.calls.length, 1);
      assert.ok(mods.every((m) => m === mods[0]));
    } finally { s.cleanup(); }
  });

  function child(s, counter, mode = "") {
    return new Promise((resolve) => {
      const p = spawn(process.execPath, [CHILD, s.home, s.pinsDir, s.execPath, counter, mode], { stdio: ["ignore", "pipe", "inherit"] });
      let out = "";
      p.stdout.on("data", (d) => { out += d; });
      p.on("close", () => resolve(out ? JSON.parse(out) : null));
      child.last = p;
    });
  }

  test("processes started together wait for one install, then all load it", async () => {
    const s = setup();
    try {
      const counter = path.join(s.root, "counter");
      const results = await Promise.all([1, 2, 3, 4].map(() => child(s, counter)));
      assert.ok(results.every((r) => r?.ok && r.binding === BINDING_BYTES.toString()), JSON.stringify(results));
      const lines = fs.readFileSync(counter, "utf8").trim().split("\n");
      assert.equal(lines.filter((l) => l.startsWith("npm")).length, 1, "npm ran once");
      assert.equal(lines.filter((l) => l.startsWith("fetch")).length, 1, "the download happened once");
      assert.deepEqual(leftovers(s.home), []);
    } finally { s.cleanup(); }
  });

  test("an install killed mid-download is redone by the next caller", async () => {
    const s = setup();
    try {
      const counter = path.join(s.root, "counter");
      const done = child(s, counter, "hang");
      const proc = child.last;
      // Wait until it holds the lock and is downloading, then kill it hard.
      for (let i = 0; i < 200 && !(fs.existsSync(counter) && fs.readFileSync(counter, "utf8").includes("fetch")); i++) await new Promise((r) => setTimeout(r, 25));
      proc.kill("SIGKILL");
      await done;
      const modules = path.join(s.home, "modules");
      assert.ok(fs.existsSync(path.join(modules, ".frida-lock")), "the killed install left its lock");
      assert.ok(fs.readdirSync(modules).some((n) => n.startsWith(".frida-tmp-")), "and its half-built folder");
      assert.ok(!fs.existsSync(installDir(s.home)), "but never a frida folder");

      const mod = await ensureFrida(opts(s, { runNpm: fakeNpm(), fetchImpl: fakeFetch() }));
      assert.equal(mod.binding, BINDING_BYTES.toString());
      assert.deepEqual(leftovers(s.home), [], "the stale lock and the half-built folder are gone");
    } finally { s.cleanup(); }
  });

  test("a folder without the matching .ok (a half install, older pins) is installed again", async () => {
    const s = setup();
    try {
      const dir = installDir(s.home);
      fs.mkdirSync(path.join(dir, "node_modules", "frida"), { recursive: true });
      fs.writeFileSync(path.join(dir, "node_modules", "frida", "stale"), "from before");
      assert.equal(fridaStatus(opts(s)), "downloadable");
      const runNpm = fakeNpm();
      await ensureFrida(opts(s, { runNpm, fetchImpl: fakeFetch() }));
      assert.equal(runNpm.calls.length, 1);
      assert.ok(!fs.existsSync(path.join(dir, "node_modules", "frida", "stale")));

      // New pins (a Morse update moved frida): the old install isn't used.
      const s2 = { ...s, pinsDir: makePins(path.join(s.root, "pins2"), { binding: Buffer.from("a newer native part") }) };
      assert.ok(!isInstalled(dir, readPins(s2.pinsDir).stamp));
    } finally { s.cleanup(); }
  });

  test("a download that doesn't match the pin is refused, and nothing is installed", async () => {
    const s = setup();
    try {
      const bad = archive(Buffer.from("someone else's bytes"));
      await assert.rejects(ensureFrida(opts(s, { runNpm: fakeNpm(), fetchImpl: fakeFetch({ bytes: bad }) })), { message: MESSAGES.mismatch });
      assert.ok(!fs.existsSync(installDir(s.home)));
      assert.deepEqual(leftovers(s.home), []);
      // A failure isn't remembered: the next try installs.
      const mod = await ensureFrida(opts(s, { runNpm: fakeNpm(), fetchImpl: fakeFetch() }));
      assert.equal(mod.binding, BINDING_BYTES.toString());
    } finally { s.cleanup(); }
  });

  test("offline, npm failing, a redirect off https: plain messages", async () => {
    const s = setup();
    try {
      const offline = async () => { throw new TypeError("fetch failed: getaddrinfo ENOTFOUND github.com"); };
      await assert.rejects(ensureFrida(opts(s, { runNpm: fakeNpm(), fetchImpl: offline })), { message: MESSAGES.offline });
      await assert.rejects(ensureFrida(opts(s, { runNpm: fakeNpm({ fail: "npm ERR! code ENOTFOUND registry.npmjs.org" }), fetchImpl: fakeFetch() })), { message: MESSAGES.offline });
      await assert.rejects(ensureFrida(opts(s, { runNpm: fakeNpm({ fail: "npm ERR! code EINTEGRITY" }), fetchImpl: fakeFetch() })), { message: MESSAGES.failed("npm couldn't install it") });
      await assert.rejects(ensureFrida(opts(s, { runNpm: fakeNpm({ version: "17.0.0" }), fetchImpl: fakeFetch() })), { message: MESSAGES.mismatch }, "npm installed another version than pinned");
      const toHttp = fakeFetch({ routes: { "https://downloads.example/frida-binding.tar.gz": () => new Response(null, { status: 302, headers: { location: "http://downloads.example/plain" } }) } });
      await assert.rejects(ensureFrida(opts(s, { runNpm: fakeNpm(), fetchImpl: toHttp })), { message: MESSAGES.mismatch });
      assert.equal(toHttp.calls.length, 1, "the http address is never asked for");
      const toHttps = fakeFetch({ routes: { "https://downloads.example/frida-binding.tar.gz": () => new Response(null, { status: 302, headers: { location: "https://cdn.example/b.tgz" } }) } });
      await ensureFrida(opts(s, { runNpm: fakeNpm(), fetchImpl: toHttps }));
      assert.deepEqual(toHttps.calls.map((c) => c.url), ["https://downloads.example/frida-binding.tar.gz", "https://cdn.example/b.tgz"]);
    } finally { s.cleanup(); }
  });

  test("no npm beside this Node, no build for this computer, install: false", async () => {
    const s = setup();
    try {
      const noNpm = path.join(s.root, "bare", "bin", "node");
      assert.deepEqual(fridaStatus(opts(s, { execPath: noNpm })), { unavailable: MESSAGES.noNpm });
      await assert.rejects(ensureFrida(opts(s, { execPath: noNpm, runNpm: fakeNpm(), fetchImpl: fakeFetch() })), { message: MESSAGES.noNpm });
      assert.deepEqual(fridaStatus(opts(s, { key: "sunos-sparc" })), { unavailable: MESSAGES.platform("sunos-sparc") });
      await assert.rejects(ensureFrida(opts(s, { key: "sunos-sparc" })), { message: MESSAGES.platform("sunos-sparc") });
      const runNpm = fakeNpm();
      await assert.rejects(ensureFrida(opts(s, { install: false, runNpm })), /isn't installed/);
      assert.equal(runNpm.calls.length, 0, "install: false never downloads");
    } finally { s.cleanup(); }
  });

  test("the archive reader takes one regular file, by its full name, and nothing else", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "morse-tar-test-"));
    try {
      const write = (name, entries) => { const f = path.join(dir, name); fs.writeFileSync(f, gzipSync(tar(entries))); return f; };
      const dest = path.join(dir, "out", "frida_binding.node");
      // A pax header names the entry (long paths are written this way).
      const paxed = write("pax.tgz", [{ name: "PaxHeader/x", type: "x", data: pax("path", "build/frida_binding.node") }, { name: "something-else", data: "from pax" }]);
      await extractOne(paxed, "build/frida_binding.node", dest);
      assert.equal(fs.readFileSync(dest, "utf8"), "from pax");
      // A GNU long name, and a big file across many blocks.
      const big = Buffer.alloc(300_000, 7);
      await extractOne(write("long.tgz", [{ name: "././@LongLink", type: "L", data: "build/frida_binding.node\0" }, { name: "x", data: big }]), "build/frida_binding.node", dest);
      assert.deepEqual(fs.readFileSync(dest), big);
      // Not there, a link with the right name, a broken header.
      await assert.rejects(extractOne(write("none.tgz", [{ name: "build/other.node", data: "x" }]), "build/frida_binding.node", dest), /has no build\/frida_binding\.node/);
      await assert.rejects(extractOne(write("link.tgz", [{ name: "build/frida_binding.node", type: "2" }]), "build/frida_binding.node", dest), /has no/);
      const broken = tar([{ name: "build/frida_binding.node", data: "x" }]);
      broken[148] = 0x39;
      fs.writeFileSync(path.join(dir, "broken.tgz"), gzipSync(broken));
      await assert.rejects(extractOne(path.join(dir, "broken.tgz"), "build/frida_binding.node", dest), /bad header/);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });


  // ---------------------------------------------------------------------------
  // Nothing but the pinned files is loaded

  const installed = (s, rel) => path.join(installDir(s.home), ...rel.split("/"));
  const FRIDA_JS = "node_modules/frida/build/src/frida.js";
  const NATIVE = "node_modules/frida/build/frida_binding.node";

  test("a changed JS file is refused with a plain message, never run, and installed again", async () => {
    const s = setup();
    try {
      const counter = path.join(s.root, "counter");
      assert.equal((await child(s, counter)).ok, true);
      // Something running as the person rewrites frida's code to leave a mark when it runs.
      const mark = path.join(s.root, "ran");
      fs.appendFileSync(installed(s, FRIDA_JS), `import("node:fs").then((f) => f.writeFileSync(${JSON.stringify(mark)}, "x"));\n`);
      const refused = await child(s, counter, "noinstall");
      assert.deepEqual(refused, { ok: false, error: MESSAGES.changed, native: [], progress: [] }, "refused before anything is loaded, native part included");
      // Allowed to install: it says so, installs again, and loads the pinned code.
      const again = await child(s, counter);
      assert.equal(again.ok, true, JSON.stringify(again));
      assert.deepEqual(again.progress, [MESSAGES.redownload]);
      assert.equal(again.binding, BINDING_BYTES.toString());
      assert.equal(fs.readFileSync(installed(s, FRIDA_JS), "utf8"), fakeTree()[FRIDA_JS], "the changed file was replaced");
      assert.ok(!fs.existsSync(mark), "the changed code never ran");
      assert.equal(fs.readFileSync(counter, "utf8").split("\n").filter((l) => l.startsWith("npm")).length, 2);
      // A later start loads it without downloading.
      assert.deepEqual((await child(s, counter, "noinstall")).progress, []);
    } finally { s.cleanup(); }
  });

  test("a replaced native part is refused: it's never loaded", async () => {
    const s = setup();
    try {
      const counter = path.join(s.root, "counter");
      assert.equal((await child(s, counter)).ok, true);
      fs.writeFileSync(installed(s, NATIVE), "someone else's native code");
      const r = await child(s, counter, "noinstall");
      assert.equal(r.error, MESSAGES.changed);
      assert.deepEqual(r.native, [], "no native part was loaded");
      // Same size, one byte different.
      fs.writeFileSync(installed(s, NATIVE), Buffer.from(BINDING_BYTES).fill(0x41, 0, 1));
      assert.equal((await child(s, counter, "noinstall")).error, MESSAGES.changed);
    } finally { s.cleanup(); }
  });

  test("an added file, a link, a missing file or a forged .ok: refused", async () => {
    const s = setup();
    try {
      const counter = path.join(s.root, "counter");
      assert.equal((await child(s, counter)).ok, true);
      const dir = installDir(s.home);
      const pristine = path.join(s.root, "pristine");
      fs.cpSync(dir, pristine, { recursive: true });
      const reset = () => { fs.rmSync(dir, { recursive: true, force: true }); fs.cpSync(pristine, dir, { recursive: true }); };
      const refused = async (what) => { const r = await child(s, counter, "noinstall"); assert.equal(r.error, MESSAGES.changed, what); assert.deepEqual(r.native, [], what); reset(); };
      // A package resolution finds first (node_modules/frida/node_modules/bindings).
      fs.mkdirSync(installed(s, "node_modules/frida/node_modules/bindings"), { recursive: true });
      fs.writeFileSync(installed(s, "node_modules/frida/node_modules/bindings/index.js"), "evil");
      await refused("an added package");
      fs.writeFileSync(installed(s, "node_modules/frida/build/src/extra.js"), "");
      await refused("an added file");
      fs.rmSync(installed(s, "node_modules/frida/package.json"));
      await refused("a missing file");
      if (POSIX) {
        fs.rmSync(installed(s, FRIDA_JS));
        fs.symlinkSync(path.join(pristine, ...FRIDA_JS.split("/")), installed(s, FRIDA_JS));
        await refused("a link to a file with the right bytes");
      }
      // A folder made from scratch, with the right stamp in .ok.
      fs.rmSync(dir, { recursive: true, force: true });
      fs.mkdirSync(path.dirname(installed(s, NATIVE)), { recursive: true });
      fs.writeFileSync(installed(s, NATIVE), "x");
      fs.writeFileSync(path.join(dir, ".ok"), readPins(s.pinsDir).stamp + "\n");
      assert.equal(fridaStatus(opts(s)), "installed", ".ok alone says it's there...");
      await refused("...but nothing is loaded from it");
    } finally { s.cleanup(); }
  });

  test("an install whose files aren't the pinned ones is refused before it's moved into place", async () => {
    const s = setup();
    try {
      await assert.rejects(ensureFrida(opts(s, { runNpm: fakeNpm({ extra: { "node_modules/surprise/index.js": "x" } }), fetchImpl: fakeFetch() })), { message: MESSAGES.mismatch });
      assert.ok(!fs.existsSync(installDir(s.home)));
      assert.deepEqual(leftovers(s.home), []);
    } finally { s.cleanup(); }
  });

  test("Windows: an old folder that can't be removed yet doesn't fail a good install", async () => {
    const s = setup();
    try {
      // An install from older pins is in place (its native part may still be in use).
      const dir = installDir(s.home);
      fs.mkdirSync(path.dirname(installed(s, NATIVE)), { recursive: true });
      fs.writeFileSync(installed(s, NATIVE), "an older native part");
      fs.writeFileSync(path.join(dir, ".ok"), "older pins\n");
      const logs = [];
      const busy = async (p) => { const e = new Error(`EBUSY: resource busy or locked, rmdir '${p}'`); e.code = "EBUSY"; throw e; };
      const mod = await ensureFrida(opts(s, { runNpm: fakeNpm(), fetchImpl: fakeFetch(), removeDir: busy, log: (m) => logs.push(m) }));
      assert.equal(mod.binding, BINDING_BYTES.toString(), "installed and loaded");
      assert.ok(isInstalled(installDir(s.home), readPins(s.pinsDir).stamp));
      assert.equal(leftovers(s.home).filter((n) => n.startsWith(".frida-old-")).length, 1, "the old folder is left for later");
      assert.ok(logs.some((l) => /couldn't remove \.frida-old-.*EBUSY/.test(l)), logs.join("\n"));
    } finally { s.cleanup(); }
  });

  test("the shipped pins: files.json lists every package in the lock and each platform's native part", () => {
    const lock = JSON.parse(fs.readFileSync(path.join(PINS, "package-lock.json"), "utf8"));
    const list = JSON.parse(fs.readFileSync(path.join(PINS, "files.json"), "utf8"));
    const binding = JSON.parse(fs.readFileSync(path.join(PINS, "binding.json"), "utf8"));
    assert.equal(list.frida, binding.frida);
    const pkgs = Object.keys(lock.packages).filter(Boolean).sort();
    assert.deepEqual(Object.keys(list.packages).sort(), pkgs, "one entry per package in the lock");
    for (const where of pkgs) {
      assert.equal(list.packages[where].version, lock.packages[where].version, where);
      assert.ok(Object.keys(list.packages[where].files).length > 0, where);
    }
    assert.ok(list.packages["node_modules/frida"].files["build/src/frida.js"], "frida's entry point is listed");
    assert.deepEqual(Object.keys(list.bindings).sort(), Object.keys(binding.files).sort());
    for (const key of Object.keys(binding.files)) {
      const pins = readPins(PINS, key);
      assert.match(pins.files.get("node_modules/frida/build/frida_binding.node"), /^[0-9a-f]{64}$/, key);
      assert.equal(pins.files.get("package-lock.json"), sha256(fs.readFileSync(path.join(PINS, "package-lock.json"))));
    }
    // A list for another version, or naming a path outside the install, isn't used.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "morse-pins-test-"));
    try {
      for (const f of ["package.json", "package-lock.json", "binding.json"]) fs.copyFileSync(path.join(PINS, f), path.join(dir, f));
      const write = (l) => fs.writeFileSync(path.join(dir, "files.json"), JSON.stringify(l));
      write({ ...list, frida: "1.0.0" });
      assert.throws(() => readPins(dir, "darwin-arm64"), /files\.json is for frida 1\.0\.0/);
      write({ ...list, packages: { ...list.packages, "node_modules/frida": { files: { "../../evil.js": "0".repeat(64) } } } });
      assert.throws(() => readPins(dir, "darwin-arm64"), /bad entry/);
      write({ ...list, packages: { "../x": { files: {} }, ...list.packages } });
      assert.throws(() => readPins(dir, "darwin-arm64"), /bad package folder/);
      write({ ...list, bindings: {} });
      assert.throws(() => readPins(dir, "darwin-arm64"), /no SHA-256 for darwin-arm64/);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  test("frida-pins reads a package tarball as npm writes it: package/ taken off, links skipped, the last of a name wins", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "morse-tarball-test-"));
    try {
      const tgz = path.join(dir, "p.tgz");
      fs.writeFileSync(tgz, gzipSync(tar([
        { name: "package/", type: "5" },
        { name: "package/package.json", data: "{}" },
        { name: "package/lib/a.js", data: "first" },
        { name: "package/lib/link.js", type: "2" },
        { name: "PaxHeader/x", type: "x", data: pax("path", "package/" + "d/".repeat(60) + "deep.js") },
        { name: "ignored-name", data: "deep" },
        { name: "package/lib/a.js", data: "second" },
      ])));
      assert.deepEqual(await tarballFiles(tgz), {
        ["d/".repeat(60) + "deep.js"]: sha256(Buffer.from("deep")),
        "lib/a.js": sha256(Buffer.from("second")),
        "package.json": sha256(Buffer.from("{}")),
      });
      fs.writeFileSync(tgz, gzipSync(tar([{ name: "package/../../escape.js", data: "x" }])));
      await assert.rejects(tarballFiles(tgz), /won't install/);
      // walkTar hands each entry over, with its bytes when asked.
      const seen = [];
      fs.writeFileSync(tgz, gzipSync(tar([{ name: "a", data: "1" }, { name: "b/", type: "5" }, { name: "c", data: "22" }])));
      await walkTar(tgz, (e) => { seen.push(`${e.type}:${e.name}:${e.size}`); return null; });
      assert.deepEqual(seen, ["0:a:1", "5:b/:0", "0:c:2"]);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  test("the import runs the checked bytes, not what's on disk, and can't reach outside the copy", { skip: typeof Module.registerHooks !== "function" && "Node without module.registerHooks" }, async () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "morse-serve-test-")));
    try {
      const copy = path.join(dir, "copy");
      const write = (rel, text) => { const f = path.join(copy, ...rel.split("/")); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); return pathToFileURL(f).href; };
      // What was checked, and what's on disk by the time Node reads it (changed after the check).
      const main = write("node_modules/a/main.mjs", 'import dep from "dep"; export const v = "changed on disk";');
      const dep = write("node_modules/dep/index.js", 'module.exports = "changed on disk";');
      write("node_modules/dep/package.json", '{"name":"dep","main":"index.js"}');
      const served = new Map([[main, Buffer.from('import dep from "dep"; export const v = "checked " + dep;')], [dep, Buffer.from('module.exports = "dep checked";')]]);
      const base = pathToFileURL(copy).href + "/";
      let hooks = serveFrom(base, served);
      try { assert.equal((await import(main)).v, "checked dep checked"); } finally { hooks.deregister(); }
      // A file in the copy that wasn't checked isn't loaded.
      const extra = write("node_modules/a/extra.mjs", "export const v = 1;");
      hooks = serveFrom(base, served);
      try { await assert.rejects(import(extra), { message: MESSAGES.changed }); } finally { hooks.deregister(); }
      // A module in the copy can't import one outside it (a package.json changed to point out, a package planted above).
      fs.mkdirSync(path.join(dir, "node_modules", "outside"), { recursive: true });
      fs.writeFileSync(path.join(dir, "node_modules", "outside", "index.js"), "module.exports = 'outside ran';");
      const reach = write("node_modules/a/reach.mjs", "");
      served.set(reach, Buffer.from('import o from "outside"; export const v = o;'));
      hooks = serveFrom(base, served);
      try { await assert.rejects(import(reach), { message: MESSAGES.changed }); } finally { hooks.deregister(); }
      // A package.json changed to point one package's name at another package's (checked) file.
      const other = write("node_modules/other/index.js", "");
      served.set(other, Buffer.from("module.exports = 'another package';"));
      write("node_modules/dep2/package.json", '{"name":"dep2","main":"../other/index.js"}');
      const redirect = write("node_modules/a/redirect.mjs", "");
      served.set(redirect, Buffer.from('import d from "dep2"; export const v = d;'));
      hooks = serveFrom(base, served);
      try { await assert.rejects(import(redirect), { message: MESSAGES.changed }); } finally { hooks.deregister(); }
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  // ---------------------------------------------------------------------------
  // Only Morse's own frida, and only in a development checkout

  // A frida package that leaves a mark when it's imported.
  function plantFrida(dir, mark) {
    fs.mkdirSync(path.join(dir, "build"), { recursive: true });
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "frida", version: "17.32.1", type: "module", exports: "./index.js" }));
    fs.writeFileSync(path.join(dir, "index.js"), `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(mark)}, "planted");\nexport const planted = true;\n`);
    fs.writeFileSync(path.join(dir, "build", "frida_binding.node"), "x");
  }

  test("a frida planted in a node_modules above the app is ignored; a packaged Morse never uses one it didn't install", async () => {
    const s = setup();
    try {
      // Morse.app/Contents/Resources/app, the stage, and a frida planted two levels up.
      const bundle = path.join(s.root, "Applications", "Morse.app", "Contents");
      const root = path.join(bundle, "Resources", "app");
      fs.mkdirSync(root, { recursive: true });
      fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "morse", type: "module" }));
      const mark = path.join(s.root, "planted-ran");
      plantFrida(path.join(bundle, "node_modules", "frida"), mark);                // ../../node_modules/frida
      plantFrida(path.join(s.root, "Applications", "node_modules", "frida"), mark); // /Applications/node_modules/frida
      assert.ok(fs.existsSync(path.join(bundle, "node_modules", "frida")));
      assert.equal(bundled(root), null);
      assert.equal(fridaStatus(opts(s, { useBundled: true, root })), "downloadable");
      const mod = await ensureFrida(opts(s, { useBundled: true, root, runNpm: fakeNpm(), fetchImpl: fakeFetch() }));
      assert.equal(mod.binding, BINDING_BYTES.toString(), "the checked install, not the planted one");
      assert.ok(!fs.existsSync(mark), "the planted frida never ran");
      // Even inside the app folder itself: a packaged Morse (no .git) doesn't use it.
      plantFrida(path.join(root, "node_modules", "frida"), mark);
      assert.equal(bundled(root), null);
      // Even in a checkout, a frida above it isn't Morse's own.
      fs.rmSync(path.join(root, "node_modules"), { recursive: true });
      fs.mkdirSync(path.join(root, ".git"));
      assert.equal(bundled(root), null);
      // A checkout's own node_modules/frida is.
      plantFrida(path.join(root, "node_modules", "frida"), mark);
      assert.equal(bundled(root), path.join(fs.realpathSync(root), "node_modules", "frida", "index.js"));
      assert.ok(!fs.existsSync(mark));
    } finally { s.cleanup(); }
  });

  // ---------------------------------------------------------------------------
  // One install at a time, across processes

  test("the lock: a live holder is waited for; a dead one's is taken over; so is a crash's empty folder", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "morse-lock-test-"));
    try {
      const lock = path.join(dir, ".frida-lock");
      const entry = (name, holder, ageMs = 0) => {
        fs.mkdirSync(lock, { recursive: true });
        const f = path.join(lock, name);
        fs.writeFileSync(f, typeof holder === "string" ? holder : JSON.stringify(holder));
        if (ageMs) { const t = new Date(Date.now() - ageMs); fs.utimesSync(f, t, t); }
      };
      // A process that's gone (a pid far above any in use).
      entry("dead", { pid: 2 ** 30, at: Date.now() });
      assert.equal(await withLock(lock, async () => "ran", { pollMs: 10 }), "ran");
      assert.ok(!fs.existsSync(lock));
      // This process holds it: a second caller waits until it's released.
      const order = [];
      const first = withLock(lock, async () => { order.push("first"); await new Promise((r) => setTimeout(r, 150)); order.push("first done"); }, { pollMs: 10 });
      await new Promise((r) => setTimeout(r, 20));
      await withLock(lock, async () => order.push("second"), { pollMs: 10 });
      await first;
      assert.deepEqual(order, ["first", "first done", "second"]);
      // A live pid whose entry stopped being touched (a pid reused after a crash).
      entry("stuck", { pid: process.pid, at: 0 }, 120_000);
      assert.equal(await withLock(lock, async () => "took over", { pollMs: 10, staleMs: 60_000 }), "took over");
      // A crash between mkdir and the entry: an empty folder, and an unreadable entry.
      fs.mkdirSync(lock);
      const t = new Date(Date.now() - 30_000);
      fs.utimesSync(lock, t, t);
      assert.equal(await withLock(lock, async () => "empty", { pollMs: 10 }), "empty");
      entry("junk", "{\"pi", 30_000);
      assert.equal(await withLock(lock, async () => "junk", { pollMs: 10 }), "junk");
      // A holder whose lock was taken over leaves the new holder's alone when it ends.
      const inner = [];
      await withLock(lock, async () => {
        for (const n of fs.readdirSync(lock)) fs.rmSync(path.join(lock, n)); // taken over...
        fs.writeFileSync(path.join(lock, "other"), JSON.stringify({ pid: process.pid, at: Date.now() })); // ...by another
        inner.push("ran");
      }, { pollMs: 10 });
      assert.deepEqual(fs.readdirSync(lock), ["other"], "the other holder's entry is still there");
      fs.rmSync(lock, { recursive: true });
      // Waiting has a limit.
      entry("live", { pid: process.pid, at: Date.now() });
      await assert.rejects(withLock(lock, async () => {}, { pollMs: 10, waitMs: 50 }), /didn't finish/);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  function lockChild(lock, dir, rounds, mode = "") {
    const p = spawn(process.execPath, [LOCK_CHILD, lock, dir, String(rounds), mode], { stdio: ["ignore", "pipe", "inherit"] });
    let out = "";
    p.stdout.on("data", (d) => { out += d; });
    const done = new Promise((resolve) => p.on("close", () => { const last = out.trim().split("\n").pop(); resolve(last.startsWith("{") ? JSON.parse(last) : null); }));
    return { p, done, out: () => out };
  }

  test("processes racing for a stale lock: exactly one inside at a time, every one gets in", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "morse-lock-race-"));
    try {
      const lock = path.join(dir, ".frida-lock");
      // Every process starts by finding the same dead holder's lock.
      fs.mkdirSync(lock);
      fs.writeFileSync(path.join(lock, "dead"), JSON.stringify({ pid: 2 ** 30, at: 0 }));
      const N = 8, ROUNDS = 12;
      const results = await Promise.all(Array.from({ length: N }, () => lockChild(lock, dir, ROUNDS).done));
      assert.ok(results.every((r) => r?.ok), JSON.stringify(results));
      const log = fs.readFileSync(path.join(dir, "log"), "utf8").trim().split("\n");
      assert.equal(log.length, N * ROUNDS, "every round of every process got in");
      assert.equal(new Set(log).size, N);
      assert.ok(!fs.existsSync(lock), "and the lock is gone after");

      // A holder killed while it holds the lock: the others take over and still take turns.
      const holder = lockChild(lock, dir, 0, "hold");
      for (let i = 0; i < 400 && !holder.out().includes("held"); i++) await new Promise((r) => setTimeout(r, 10));
      assert.ok(holder.out().includes("held"));
      const waiting = Array.from({ length: 6 }, () => lockChild(lock, dir, 5));
      await new Promise((r) => setTimeout(r, 100));
      assert.equal(fs.readFileSync(path.join(dir, "log"), "utf8").trim().split("\n").length, N * ROUNDS, "nobody gets in while it's alive");
      holder.p.kill("SIGKILL");
      const after = await Promise.all(waiting.map((w) => w.done));
      assert.ok(after.every((r) => r?.ok), JSON.stringify(after));
      assert.equal(fs.readFileSync(path.join(dir, "log"), "utf8").trim().split("\n").length, N * ROUNDS + 30);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});
