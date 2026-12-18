// What goes into a release besides the host: the size budget
// (app/scripts/size-budget.mjs), the pinned Node.js the host downloads
// (app/scripts/node-pins.mjs, app/host/runtime.json), the pinned Frida
// downloaded on demand (app/ondemand/frida, app/scripts/frida-pins.mjs), the
// stage (app/scripts/stage.mjs), and the design kit the pages are built from
// (app/renderer/scripts/fetch-kit.mjs).
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BUDGET, checkBudget, enforce } from "../../app/scripts/size-budget.mjs";
import { MAC_KEYS, NODE_TEAM, PLATFORMS, RELEASERS, cdhashOf, newestOf, parseShasums, runtimePins, signerOf } from "../../app/scripts/node-pins.mjs";
import { NAPI, PLATFORMS as FRIDA_PLATFORMS, bindingUrl, manifest } from "../../app/scripts/frida-pins.mjs";
import { HOST_FILES, INSTALL_ARGS, bundleManifest, entryName, entrySource, shellFiles, stageManifest, usedSpecifiers } from "../../app/scripts/stage.mjs";
import { integrityOf, lockedIntegrity } from "../../app/renderer/scripts/fetch-kit.mjs";
import { readPins } from "../../src/adapters/native/frida.js";
import { names } from "../../app/scripts/feeds.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, "..", "..");
const json = (...p) => JSON.parse(readFileSync(path.join(ROOT, ...p), "utf8"));

test("size budget: a Mac zip or dmg, or the Windows installer, of 10,000,000 bytes or more fails the release", () => {
  assert.equal(BUDGET, 10_000_000);
  const v = "2.0.8";
  const files = [
    { name: names.macZip(v, "arm64"), size: 9_999_999 },
    { name: names.macDmg(v, "x64"), size: 10_000_000 },
    { name: names.winExe(v), size: 12_000_000 },
    { name: names.linuxAppImage(v), size: 90_000_000 },
    { name: names.macUpdate(v, "arm64"), size: 20_000_000 },
    { name: "latest-mac.yml", size: 1 },
  ];
  const { checked, over } = checkBudget(files);
  assert.deepEqual(checked.map((f) => f.name), [names.macZip(v, "arm64"), names.macDmg(v, "x64"), names.winExe(v)], "Linux and the update archives have no cap");
  assert.deepEqual(over.map((f) => f.name), [names.macDmg(v, "x64"), names.winExe(v)]);

  const dir = mkdtempSync(path.join(os.tmpdir(), "morse-budget-"));
  try {
    const put = (name, size) => { writeFileSync(path.join(dir, name), ""); truncateSync(path.join(dir, name), size); };
    put(names.macZip(v, "arm64"), 9_999_999);
    const lines = [];
    assert.equal(enforce(dir, BUDGET, (l) => lines.push(l)).length, 1);
    assert.deepEqual(lines, ["size: Morse-2.0.8-mac-arm64.zip 10.00 MB"]);
    put(names.winExe(v), 10_000_000);
    assert.throws(() => enforce(dir, BUDGET, () => {}), /over the 10,000,000-byte budget: Morse-2\.0\.8-win-x64\.exe \(10,000,000 bytes\)/);
    // The command fails too, and fails on a folder with nothing to check.
    const cli = (d) => spawnSync(process.execPath, [path.join(ROOT, "app", "scripts", "size-budget.mjs"), d], { encoding: "utf8" });
    assert.equal(cli(dir).status, 1);
    const empty = path.join(dir, "empty");
    mkdirSync(empty);
    assert.match(cli(empty).stderr, /no Mac or Windows package/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
  // release.mjs can't skip it.
  const release = readFileSync(path.join(ROOT, "app", "scripts", "release.mjs"), "utf8");
  assert.match(release, /^\s*enforce\(OUT\);$/m);
});

test("Node.js pins: SHASUMS256.txt parsed strictly, one archive per platform the host runs on", () => {
  const sums = parseShasums(readFileSync(path.join(HERE, "fixtures", "node-v24.24.0-SHASUMS256.txt"), "utf8"));
  assert.equal(sums.get("win-arm64/node.exe"), "d195496fd982b3eb399836039a4e94a110c887aa500d33ac3e4c0a4f347de096");
  const pins = runtimePins("24.24.0", sums);
  assert.deepEqual(Object.keys(pins.files), ["darwin-arm64", "darwin-x64", "win32-x64", "linux-x64"]);
  assert.deepEqual(pins.files["darwin-arm64"], { url: "https://nodejs.org/dist/v24.24.0/node-v24.24.0-darwin-arm64.tar.xz", sha256: "b44dda7ea8b483f634fc68905757ce3f75f20a52467d748a12dfc364eb605960" });
  assert.equal(pins.files["win32-x64"].url, "https://nodejs.org/dist/v24.24.0/node-v24.24.0-win-x64.zip");
  assert.throws(() => parseShasums("b44dda7e  node.tar.xz"), /isn't "<sha256>  <file>"/);
  assert.throws(() => parseShasums(`${"a".repeat(64)}  ../../etc/passwd x`), /isn't/);
  assert.throws(() => parseShasums(`${"a".repeat(64)}  f\n${"b".repeat(64)}  f`), /twice with different hashes/);
  assert.throws(() => runtimePins("24.24.0", new Map()), /has no node-v24\.24\.0-darwin-arm64\.tar\.xz/);
  assert.throws(() => runtimePins("24.24.0; rm", sums), /isn't a Node\.js release version/);
  assert.equal(newestOf([{ version: "v25.1.0" }, { version: "v24.9.0" }, { version: "v24.24.0" }, { version: "v24.10.1" }, { version: "v24.25.0-rc.1" }]), "24.24.0");
  assert.throws(() => newestOf([{ version: "v22.1.0" }]), /no 24\.x release/);
  // Only a good signature counts, and the key behind it.
  const fpr = RELEASERS[0];
  assert.equal(signerOf(`[GNUPG:] GOODSIG X\n[GNUPG:] VALIDSIG ${"A".repeat(40)} 2026-12-07 1 0 4 0 22 10 00 ${fpr}\n`), fpr);
  assert.equal(signerOf("[GNUPG:] BADSIG X"), null);
});

test("app/host/runtime.json: a Node 24 for each platform, from nodejs.org, with its SHA-256; a Mac's with its signature", () => {
  const rt = json("app", "host", "runtime.json");
  assert.match(rt.version, /^24\.\d+\.\d+$/);
  assert.deepEqual(Object.keys(rt.files).sort(), Object.keys(PLATFORMS).sort());
  for (const [key, { url, sha256, cdhash }] of Object.entries(rt.files)) {
    assert.equal(url, `https://nodejs.org/dist/v${rt.version}/${PLATFORMS[key](rt.version)}`, key);
    assert.match(sha256, /^[0-9a-f]{64}$/, key);
    if (key.startsWith("darwin-")) assert.match(cdhash, /^[0-9a-f]{40}$/, key);
    else assert.equal(cdhash, undefined, key);
  }
  assert.equal(rt.team, "HX7739G8FX", "the Node.js Foundation's Developer ID team");
  assert.deepEqual(MAC_KEYS, ["darwin-arm64", "darwin-x64"]);
});

test("Node.js pins: with the Macs' cdhashes, runtime.json names the team and each Mac node's cdhash", () => {
  const sums = parseShasums(readFileSync(path.join(HERE, "fixtures", "node-v24.24.0-SHASUMS256.txt"), "utf8"));
  const cd = { "darwin-arm64": "45134319e050f231c1a1f616bb713b5febd65e70", "darwin-x64": "cdef7086af0af3954a32dfd220cccdcb6b178f47" };
  const pins = runtimePins("24.24.0", sums, cd);
  assert.equal(pins.team, NODE_TEAM);
  assert.equal(pins.files["darwin-arm64"].cdhash, cd["darwin-arm64"]);
  assert.equal(pins.files["linux-x64"].cdhash, undefined);
  assert.deepEqual(pins, json("app", "host", "runtime.json"), "the pins in the repository are these");
  assert.throws(() => runtimePins("24.24.0", sums, { "darwin-arm64": cd["darwin-arm64"] }), /no cdhash for darwin-x64/);
  assert.throws(() => runtimePins("24.24.0", sums, { ...cd, "darwin-x64": "XYZ" }), /no cdhash for darwin-x64/);
});

// A thin 64-bit Mach-O with one load command, LC_CODE_SIGNATURE, pointing at
// a superblob of code directories ([slot, hashType, body]).
function machO(cds) {
  const blobs = cds.map(([, type, body]) => {
    const b = Buffer.alloc(44 + body.length);
    b.writeUInt32BE(0xfade0c02, 0); b.writeUInt32BE(b.length, 4); b[37] = type; Buffer.from(body).copy(b, 44);
    return b;
  });
  const head = 12 + 8 * cds.length;
  const sb = Buffer.alloc(head);
  sb.writeUInt32BE(0xfade0cc0, 0); sb.writeUInt32BE(head + blobs.reduce((n, b) => n + b.length, 0), 4); sb.writeUInt32BE(cds.length, 8);
  let off = head;
  cds.forEach(([slot], i) => { sb.writeUInt32BE(slot, 12 + i * 8); sb.writeUInt32BE(off, 16 + i * 8); off += blobs[i].length; });
  const sig = Buffer.concat([sb, ...blobs]);
  const h = Buffer.alloc(32 + 16);
  h.writeUInt32LE(0xfeedfacf, 0); h.writeUInt32LE(1, 16); h.writeUInt32LE(16, 20);
  h.writeUInt32LE(0x1d, 32); h.writeUInt32LE(16, 36); h.writeUInt32LE(h.length, 40); h.writeUInt32LE(sig.length, 44);
  return { bin: Buffer.concat([h, sig]), blobs };
}

test("cdhashOf: the best code directory's hash, cut to 20 bytes; anything else is refused", async () => {
  const { createHash } = await import("node:crypto");
  const { bin, blobs } = machO([[0, 1, "sha1 cd"], [0x1000, 2, "sha256 cd"]]);
  assert.equal(cdhashOf(bin), createHash("sha256").update(blobs[1]).digest("hex").slice(0, 40), "SHA-256 over SHA-1");
  const only1 = machO([[0, 1, "only"]]);
  assert.equal(cdhashOf(only1.bin), createHash("sha1").update(only1.blobs[0]).digest("hex"));
  assert.throws(() => cdhashOf(Buffer.from("not a binary at all, just text here")), /thin 64-bit Mach-O/);
  assert.throws(() => cdhashOf(bin.subarray(0, bin.length - 10)), /out of bounds|ends too soon/);
  const unsigned = Buffer.from(bin); unsigned.writeUInt32LE(0x19, 32); // LC_SEGMENT_64, no signature
  assert.throws(() => cdhashOf(unsigned), /no code signature/);
  const fat = Buffer.from(bin); fat.writeUInt32BE(0xcafebabe, 0);
  assert.throws(() => cdhashOf(fat), /thin 64-bit Mach-O/);
});

test("cdhashOf: what codesign says of this Node", { skip: process.platform !== "darwin" }, () => {
  const r = spawnSync("codesign", ["-dvvv", process.execPath], { encoding: "utf8" });
  const want = /^CDHash=([0-9a-f]{40})$/m.exec(r.stderr || "")?.[1];
  if (!want) return; // an unsigned Node (a local build)
  assert.equal(cdhashOf(readFileSync(process.execPath)), want);
});

test("Frida on demand: one pinned version, everywhere, with every download checked", () => {
  const pinsDir = path.join(ROOT, "app", "ondemand", "frida");
  const binding = json("app", "ondemand", "frida", "binding.json");
  const version = binding.frida;
  assert.match(version, /^\d+\.\d+\.\d+$/);
  assert.deepEqual(json("app", "ondemand", "frida", "package.json"), manifest(version));
  // The tests run against the same Frida the app installs.
  const root = json("package.json");
  assert.equal(root.devDependencies.frida, version);
  assert.ok(!root.dependencies?.frida && !root.optionalDependencies?.frida, "never installed with Morse itself");
  // The lock: exact versions, each from the npm registry over https with its sha512.
  const lock = json("app", "ondemand", "frida", "package-lock.json");
  assert.equal(lock.packages[""].dependencies.frida, version);
  assert.equal(lock.packages["node_modules/frida"].version, version);
  for (const [where, p] of Object.entries(lock.packages)) {
    if (!where) continue;
    assert.match(p.resolved, /^https:\/\/registry\.npmjs\.org\//, where);
    assert.match(p.integrity, /^sha512-/, where);
  }
  // The native part, per platform, by address and SHA-256.
  assert.equal(binding.napi, NAPI);
  assert.equal(binding.file, "build/frida_binding.node");
  assert.deepEqual(Object.keys(binding.files).sort(), [...FRIDA_PLATFORMS].sort());
  for (const [key, f] of Object.entries(binding.files)) {
    assert.equal(f.url, bindingUrl(version, key));
    assert.match(f.url, /^https:\/\/github\.com\/frida\/frida\/releases\/download\//);
    assert.match(f.sha256, /^[0-9a-f]{64}$/);
    assert.ok(Number.isInteger(f.size) && f.size > 1_000_000 && f.size < 200_000_000, key);
  }
  const pins = readPins(pinsDir, "darwin-arm64");
  assert.equal(pins.version, version);
  assert.equal(pins.binding.sha256, binding.files["darwin-arm64"].sha256);
  assert.match(pins.stamp, /^[0-9a-f]{64}$/);
});

test("the stage: the shell's own files, the host's, production dependencies only", () => {
  // shellFiles follows relative imports from main.js, and refuses development tools.
  const files = {
    "main.js": 'import { a } from "./a.js";\nconst b = await import("./lib/b.mjs");\nimport x from "../src/x.js";\nimport y from "electron";',
    "a.js": 'const u = new URL("./ui/page.html", import.meta.url);',
    "lib/b.mjs": 'export * from "../a.js";',
    "ui/page.html": "<p>",
  };
  const dir = "/app";
  const read = (f) => files[path.relative(dir, f)];
  const exists = mkdtempSync(path.join(os.tmpdir(), "morse-stage-"));
  try {
    for (const [f, text] of Object.entries(files)) { mkdirSync(path.dirname(path.join(exists, f)), { recursive: true }); writeFileSync(path.join(exists, f), text); }
    assert.deepEqual(shellFiles(exists, "main.js", (f) => read(path.join(dir, path.relative(exists, f)))), ["a.js", "lib/b.mjs", "main.js", "ui/page.html"]);
    writeFileSync(path.join(exists, "a.js"), 'import "./shots.js";');
    writeFileSync(path.join(exists, "shots.js"), "");
    assert.throws(() => shellFiles(exists), /imports app\/shots\.js, a development tool/);
    writeFileSync(path.join(exists, "a.js"), 'import "./gone.js";');
    assert.throws(() => shellFiles(exists), /app\/gone\.js is imported but isn't there/);
  } finally { rmSync(exists, { recursive: true, force: true }); }
  // The real shell: the host's bridge files ship, the dev tools don't.
  const real = shellFiles();
  assert.ok(real.includes("main.js") && !real.includes("shots.js"));
  assert.deepEqual(HOST_FILES, ["host/electron.js", "host/inject.js"]);

  // Bundled dependencies keep each subpath the code uses.
  const used = usedSpecifiers(["f"], ["@strands-agents/sdk", "posthog-node"], () => 'import "@strands-agents/sdk"; import("@strands-agents/sdk/multiagent"); require("posthog-node")');
  assert.deepEqual(used.get("@strands-agents/sdk"), ["@strands-agents/sdk", "@strands-agents/sdk/multiagent"]);
  assert.equal(entryName("@strands-agents/sdk", "@strands-agents/sdk/vended-tools/subagent"), "vended-tools-subagent");
  assert.deepEqual(bundleManifest("@strands-agents/sdk", "1.0.0", used.get("@strands-agents/sdk")).exports, { ".": "./index.js", "./multiagent": "./multiagent.js" });
  assert.equal(entrySource("x", ["a", "default"]), 'export * from "x";\nexport { default } from "x";\n');

  // What the app needs at run time: the service's dependencies, never Electron or the on-demand tools.
  const m = stageManifest(json("app", "package.json"), json("package.json"));
  assert.equal(m.main, "app/main.js");
  for (const banned of ["electron", "electron-updater", "electron-builder", "frida", "rea-agents", "@tauri-apps/cli"]) assert.ok(!(banned in m.dependencies), banned);
  assert.ok(!json("package.json").optionalDependencies, "nothing optional: Frida and REA are fetched when needed");
  const app = json("app", "package.json");
  assert.deepEqual(Object.keys(app.devDependencies || {}), ["@tauri-apps/cli"], "the app's only package is the build tool");
  assert.ok(!app.dependencies);
});

test("the stage installs from bun.lock: production only, nothing resolved anew, no package's scripts, through an empty cache of its own", () => {
  assert.deepEqual(INSTALL_ARGS.slice(0, 4), ["install", "--frozen-lockfile", "--production", "--ignore-scripts"]);
  assert.ok(INSTALL_ARGS.includes("--linker=hoisted"), "one folder per package, as bundleDependencies and licenses() read them");
  const stage = readFileSync(path.join(ROOT, "app", "scripts", "stage.mjs"), "utf8");
  assert.match(stage, /cpSync\(path\.join\(ROOT, "bun\.lock"\), path\.join\(STAGE, "bun\.lock"\)\);\n\s+installDependencies\(STAGE\);/);
  // bun trusts a package already in its cache without checking it against the lock.
  assert.match(stage, /const cache = mkdtempSync\(path\.join\(os\.tmpdir\(\), "morse-stage-cache-"\)\);/);
  assert.match(stage, /execFileSync\("bun", INSTALL_ARGS, \{ cwd: dir, stdio: "inherit", env: \{ \.\.\.process\.env, BUN_INSTALL_CACHE_DIR: cache \} \}\);\n\s+\} finally \{\n\s+rmSync\(cache, \{ recursive: true, force: true \}\);/);
  assert.doesNotMatch(stage, /execFileSync\("npm"|"ci", "--omit=dev"/, "npm installs nothing for the stage");
  // One lock per package, bun's: an npm lock beside it would drift from it.
  for (const dir of ["", "app", "app/renderer"]) {
    assert.ok(existsSync(path.join(ROOT, dir, "bun.lock")), `${dir || "."}/bun.lock`);
    assert.ok(!existsSync(path.join(ROOT, dir, "package-lock.json")), `${dir || "."}/package-lock.json is gone`);
  }
});

test("the design kit: bun.lock pins its tarball's sha512, and fetch-kit checks a pack against it before anything is installed", () => {
  const lock = readFileSync(path.join(ROOT, "app", "renderer", "bun.lock"), "utf8");
  const pinned = lockedIntegrity(lock);
  assert.match(pinned, /^sha512-[A-Za-z0-9+/]{86}==$/);
  assert.match(lock, /"@sam\/design-system": "file:\.kit\/sam-design-system\.tgz"/, "the kit is the packed file, nothing else");
  assert.throws(() => lockedIntegrity(lock.replace(pinned, "")), /no sha512 for @sam\/design-system/);
  assert.throws(() => lockedIntegrity("{}"), /no sha512 for @sam\/design-system/);
  const dir = mkdtempSync(path.join(os.tmpdir(), "morse-kit-test-"));
  try {
    const f = path.join(dir, "kit.tgz");
    writeFileSync(f, "a pack");
    assert.equal(integrityOf(f), "sha512-TCr8MtaAh/cV7SKgaR3sJ2PsfK7Nnb8rIXppIpuFeFU3zsTVAycKThl0SFlSbrUMX++aQxVcQw/0DSiNM3xXIA==");
  } finally { rmSync(dir, { recursive: true, force: true }); }
  // The pack is bun's, with no package scripts, and both ways in are checked.
  const kit = readFileSync(path.join(ROOT, "app", "renderer", "scripts", "fetch-kit.mjs"), "utf8");
  assert.match(kit, /run\("bun", \["pm", "pack", "--ignore-scripts", "--quiet", "--filename", TARBALL\], packageDir\)/);
  assert.match(kit, /const got = integrityOf\(TARBALL\), want = lockedIntegrity\(readFileSync\(LOCK, "utf8"\)\);\n\s+if \(got !== want\) \{[\s\S]*?process\.exit\(1\);/);
  assert.match(kit, /try \{ return integrityOf\(TARBALL\) === lockedIntegrity\(readFileSync\(LOCK, "utf8"\)\); \} catch \{ return false; \}/, "a tarball already there is checked too, not only its stamp");
  // build:ui packs, then installs from the lock (which checks the hash again), then builds.
  assert.equal(json("app", "package.json").scripts["build:ui"], "bun run --cwd renderer kit && bun install --cwd renderer --frozen-lockfile && bun run --cwd renderer build");
});
