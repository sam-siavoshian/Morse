// Packaging and releasing (app/host/tauri.conf.json, app/scripts/,
// .github/workflows/release.yml, site/install.*): apps update from the newest
// GitHub release, the install scripts download from it, every update package
// is signed with the key the host checks, no secret is in the repository,
// no build step ever sees a signing secret, only the tagged commit is
// published, and a release never runs on a pull request.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { plan, sha256sums, notesFor, hostFeed, PUBKEY, checkNewer, checkTagCommit } from "../../app/scripts/publish-release.mjs";
import { electronFeed, names, sha512, tauriFeed, tauriPlatformOf, verifyUpdateSignature } from "../../app/scripts/feeds.mjs";
import { MAC_TARGETS, buildEnv, bundleDir, findSigntool, isSecretName, packageMac, retry, signerEnv, signtoolArgs, signUpdate, signUpdates, signWindows, tauriBuildArgs, windowsCertificate } from "../../app/scripts/release.mjs";
import { testKey } from "../helpers/minisign.js";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const APP = path.join(ROOT, "app");
const read = (...p) => readFileSync(path.join(ROOT, ...p), "utf8");
const conf = () => JSON.parse(read("app", "host", "tauri.conf.json"));
const GITHUB_FEED = "https://github.com/sam-siavoshian/Morse/releases/latest/download";

test("apps update from the newest GitHub release, checked with Morse's update key", () => {
  const c = conf();
  assert.deepEqual(c.plugins.updater.endpoints, [`${GITHUB_FEED}/latest.json`]);
  assert.ok(!c.plugins.updater.dangerousInsecureTransportProtocol, "https only");
  // The public key is a minisign key (the host refuses any update not signed by its private half).
  const text = Buffer.from(PUBKEY(), "base64").toString("utf8").split("\n");
  assert.match(text[0], /^untrusted comment: minisign public key/);
  assert.equal(Buffer.from(text[1], "base64").length, 42);
  assert.equal(c.identifier, "app.morse.desktop", "the bundle id the Electron builds' updater and macOS's permissions know");
  assert.equal(c.mainBinaryName, "Morse", "the name install.sh closes, and the NSIS hook starts");
});

test("the install scripts, the release workflow and both updaters read the same files", () => {
  const sh = read("site", "install.sh");
  const ps1 = read("site", "install.ps1");
  const workflow = read(".github", "workflows", "release.yml");
  assert.match(sh, /^REPO="https:\/\/github\.com\/sam-siavoshian\/Morse"$/m);
  assert.match(ps1, /\$repo = 'sam-siavoshian\/Morse'/);
  assert.ok(workflow.includes(`FEED: ${GITHUB_FEED}`));
  // The names the scripts look for are the names release.mjs builds.
  const v = "9.8.7";
  for (const [file, end] of [[names.macZip(v, "arm64"), "-mac-arm64.zip"], [names.macZip(v, "x64"), "-mac-x64.zip"], [names.linuxAppImage(v), "-linux-x86_64.AppImage"]]) {
    assert.equal(file, `Morse-${v}${end}`);
    assert.ok(sh.includes(`"${end}"`), `install.sh looks for ${end}`);
  }
  assert.equal(names.winExe(v), `Morse-${v}-win-x64.exe`);
  assert.ok(ps1.includes('"Morse-$($t.Substring(1))-win-x64.exe"'), "install.ps1 looks for Morse-<version>-win-x64.exe");
  // install.ps1 runs the installer with /S --force-run: the NSIS hook opens Morse on --force-run.
  assert.match(ps1, /-ArgumentList '\/S', '--force-run'/);
  // The Electron builds' updater picks the Mac zip by "arm64" in its name, and the Intel one otherwise.
  assert.ok(names.macZip(v, "arm64").includes("arm64") && !names.macZip(v, "x64").includes("arm64"));
  // The workflow keeps every file publish-release.mjs needs.
  for (const glob of ["*.dmg", "*.zip", "*.exe", "*.AppImage", "*.app.tar.gz", "*.sig", "latest*.yml"]) assert.ok(workflow.includes(`app/dist/release/${glob}`), `the build uploads ${glob}`);
});

test("the packages: an app, then a zip, a dmg and an update archive per Mac; NSIS for Windows; an AppImage for Linux", () => {
  const c = conf();
  for (const b of ["app", "dmg", "nsis", "appimage"]) assert.ok(c.bundle.targets.includes(b), `tauri.conf.json can build ${b}`);
  assert.deepEqual(tauriBuildArgs({ bundles: "app", target: MAC_TARGETS.arm64 }).slice(0, 6), ["build", "--ci", "--bundles", "app", "--target", "aarch64-apple-darwin"]);
  assert.equal(MAC_TARGETS.x64, "x86_64-apple-darwin");
  const args = tauriBuildArgs({ bundles: "nsis" });
  assert.ok(!args.includes("--target"));
  const configs = args.flatMap((a, i) => (args[i - 1] === "--config" ? [a] : []));
  assert.equal(configs[0], path.join(APP, "host", "tauri.bundle.json"), "the stage goes in as resources");
  assert.deepEqual(JSON.parse(configs[1]), { bundle: { createUpdaterArtifacts: false } }, "update archives are made after the Mac app is signed");
  const bundle = JSON.parse(read("app", "host", "tauri.bundle.json")).bundle;
  assert.deepEqual(bundle.resources, { "../dist/stage/": "" });
  assert.equal(bundleDir(MAC_TARGETS.arm64), path.join(APP, "host", "target", "aarch64-apple-darwin", "release", "bundle"));
  assert.equal(c.bundle.macOS.hardenedRuntime, true);
  assert.equal(c.bundle.windows.nsis.installMode, "currentUser", "per user, as the Electron builds were: no admin prompt");
  assert.equal(c.bundle.windows.nsis.installerHooks, "windows/hooks.nsh", "the hook that moves the Electron install over");
  // The host's updater: which package each OS installs.
  assert.equal(tauriPlatformOf(names.macUpdate("2.0.8", "arm64")), "darwin-aarch64");
  assert.equal(tauriPlatformOf(names.macUpdate("2.0.8", "x64")), "darwin-x86_64");
  assert.equal(tauriPlatformOf(names.winExe("2.0.8")), "windows-x86_64");
  assert.equal(tauriPlatformOf(names.linuxAppImage("2.0.8")), "linux-x86_64");
  for (const f of [names.macZip("2.0.8", "arm64"), names.macDmg("2.0.8", "x64"), "Morse-2.0.8-win-x64.exe.sig", "Morse-x-win-x64.exe"]) assert.equal(tauriPlatformOf(f), null, f);
});

test("no secret in the repository: signing keys come from the environment or GitHub secrets", () => {
  const workflow = read(".github", "workflows", "release.yml");
  const release = read("app", "scripts", "release.mjs");
  for (const name of ["TAURI_SIGNING_PRIVATE_KEY", "TAURI_SIGNING_PRIVATE_KEY_PASSWORD", "MAC_CSC_LINK", "MAC_CSC_KEY_PASSWORD", "APPLE_APP_SPECIFIC_PASSWORD", "WIN_CSC_LINK", "WIN_CSC_KEY_PASSWORD"]) {
    assert.match(workflow, new RegExp(`secrets\\.${name}\\b`), `${name} comes from GitHub secrets`);
  }
  // Every value given to a key-like variable is a secrets reference.
  for (const m of workflow.matchAll(/^\s*([A-Z_]*(?:PASSWORD|SECRET|PRIVATE_KEY|_LINK|ACCESS_KEY_ID|APPLE_ID|TEAM_ID)[A-Z_]*):\s*(.+)$/gm)) {
    assert.match(m[2], /secrets\./, `${m[1]} is set from a secret, not written here`);
  }
  // The update key reaches the signer through the environment, never an argument or a file.
  const signer = release.split("\n").filter((l) => l.includes('"signer"'));
  assert.equal(signer.length, 1);
  assert.doesNotMatch(signer[0], /--private-key|"-k"|"-f"|"-p"|--password/);
  assert.doesNotMatch(release, /PRIVATE_KEY_PATH/);
  // No private key anywhere in the host's folder.
  const files = execFileSync("git", ["ls-files", "-co", "--exclude-standard", "app/host", "app/scripts"], { cwd: ROOT, encoding: "utf8" }).split("\n").filter(Boolean);
  for (const f of files) {
    if (!existsSync(path.join(ROOT, f))) continue;
    const text = readFileSync(path.join(ROOT, f)).toString("latin1");
    assert.ok(!/secret key|BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY/.test(text) && !text.includes(Buffer.from("rsign encrypted secret key").toString("base64").slice(0, 20)), `${f} holds no private key`);
  }
});

test("the release workflow runs on a version tag or by hand, never on a pull request", () => {
  const workflow = read(".github", "workflows", "release.yml");
  const on = workflow.slice(workflow.indexOf("\non:"), workflow.indexOf("\npermissions:"));
  assert.doesNotMatch(on, /pull_request/);
  assert.match(on, /tags: \["v\*\.\*\.\*"\]/);
  assert.match(on, /workflow_dispatch/);
  assert.match(workflow, /permissions:\n {2}contents: read/);
  assert.match(workflow, /run: bun run release build\n/, "the build runs release.mjs, which enforces the size budget");
});

// A release folder as the three builds leave it, signed with a throwaway key.
function folder(version = "2.0.8", key = testKey()) {
  const files = {};
  const add = (name, bytes) => { files[name] = Buffer.from(bytes); };
  const signed = (name) => { add(name, `the bytes of ${name}`); add(`${name}.sig`, key.signature(files[name], { version })); };
  for (const arch of ["arm64", "x64"]) { add(names.macZip(version, arch), `zip ${arch}`); add(names.macDmg(version, arch), `dmg ${arch}`); signed(names.macUpdate(version, arch)); }
  signed(names.winExe(version));
  signed(names.linuxAppImage(version));
  const feed = (file, list) => { add(file, electronFeed({ version, files: list.map((n) => ({ name: n, sha512: sha512(files[n]), size: files[n].length })) })); };
  feed("latest-mac.yml", [names.macZip(version, "arm64"), names.macZip(version, "x64")]);
  feed("latest.yml", [names.winExe(version)]);
  feed("latest-linux.yml", [names.linuxAppImage(version)]);
  add("builder-debug.yml", "not published");
  return { files, key, list: Object.keys(files), text: (f) => files[f]?.toString("utf8"), bytes: (f) => files[f] };
}

test("a release publishes every file its feeds name, all of one version, each update package with its signature, or nothing", () => {
  const r = folder();
  const p = plan(r.list, r.text);
  assert.deepEqual(p.feeds, ["latest-linux.yml", "latest-mac.yml", "latest.yml"]);
  assert.equal(p.version, "2.0.8");
  assert.equal(p.tag, "v2.0.8");
  assert.ok(!p.assets.includes("builder-debug.yml"));
  assert.equal(p.assets.length, 12, "4 Mac packages, 2 Mac update archives, the exe, the AppImage, and 4 signatures");
  const without = (f) => r.list.filter((x) => x !== f);
  assert.throws(() => plan(without("Morse-2.0.8-mac-x64.zip"), r.text), /names Morse-2\.0\.8-mac-x64\.zip/);
  assert.throws(() => plan(without("Morse-2.0.8-win-x64.exe.sig"), r.text), /Morse-2\.0\.8-win-x64\.exe has no Morse-2\.0\.8-win-x64\.exe\.sig: build with TAURI_SIGNING_PRIVATE_KEY set/);
  assert.throws(() => plan(without("Morse-2.0.8-mac-arm64.app.tar.gz"), r.text), /\.app\.tar\.gz\.sig is here without/);
  assert.throws(() => plan([...r.list, "Morse-2.0.7-mac-arm64.dmg"], r.text), /Morse-2\.0\.7-mac-arm64\.dmg is from 2\.0\.7, the feeds say 2\.0\.8/);
  assert.throws(() => plan(["Morse.exe"], () => ""), /no latest\*\.yml/);
  assert.throws(() => plan(r.list, (f) => (f === "latest.yml" ? r.text(f).replace("2.0.8", "2.0.9") : r.text(f))), /different versions/);
  assert.throws(() => plan(["latest.yml"], () => "files: []\n"), /no version/);
  assert.throws(() => plan(["latest.yml"], () => "version: 2.0.1-beta.1\n"), /isn't a release version/);
});

test("latest.json: one entry per OS, downloaded from this release, each signature checked as the host checks it", () => {
  const r = folder();
  const { assets, version } = plan(r.list, r.text);
  const feed = hostFeed({ assets, version, notes: "- new", readText: r.text, readBytes: r.bytes, pubkey: r.key.pubkey, pubDate: "2026-12-16T00:00:00.000Z" });
  assert.deepEqual(Object.keys(feed.platforms).sort(), ["darwin-aarch64", "darwin-x86_64", "linux-x86_64", "windows-x86_64"]);
  assert.equal(feed.version, "2.0.8");
  assert.equal(feed.notes, "- new");
  assert.equal(feed.platforms["windows-x86_64"].url, "https://github.com/sam-siavoshian/Morse/releases/download/v2.0.8/Morse-2.0.8-win-x64.exe");
  assert.equal(feed.platforms["darwin-aarch64"].signature, r.text("Morse-2.0.8-mac-arm64.app.tar.gz.sig"));
  for (const [key, { url, signature }] of Object.entries(feed.platforms)) {
    assert.equal(verifyUpdateSignature(r.bytes(path.basename(url)), signature, r.key.pubkey), "2.0.8", key);
  }
  // Signed with another key (a rotated or wrong TAURI_SIGNING_PRIVATE_KEY): nothing is published.
  assert.throws(() => hostFeed({ assets, version, readText: r.text, readBytes: r.bytes, pubkey: testKey().pubkey }), /signed with another key .*is TAURI_SIGNING_PRIVATE_KEY the key/);
  // A package changed after it was signed.
  const tampered = (f) => (f === "Morse-2.0.8-win-x64.exe" ? Buffer.from("other bytes") : r.bytes(f));
  assert.throws(() => hostFeed({ assets, version, readText: r.text, readBytes: tampered, pubkey: r.key.pubkey }), /Morse-2\.0\.8-win-x64\.exe\.sig: the signature doesn't match the file/);
  // Signed for another version, or without one.
  const other = folder("2.0.8", r.key);
  other.files["Morse-2.0.8-linux-x86_64.AppImage.sig"] = Buffer.from(r.key.signature(other.bytes("Morse-2.0.8-linux-x86_64.AppImage"), { version: "2.0.7" }));
  assert.throws(() => hostFeed({ assets, version, readText: other.text, readBytes: other.bytes, pubkey: r.key.pubkey }), /bound to version 2\.0\.7, not 2\.0\.8/);
  other.files["Morse-2.0.8-linux-x86_64.AppImage.sig"] = Buffer.from(r.key.signature(other.bytes("Morse-2.0.8-linux-x86_64.AppImage")));
  assert.throws(() => hostFeed({ assets, version, readText: other.text, readBytes: other.bytes, pubkey: r.key.pubkey }), /bound to version none/);
  // A trusted comment edited after signing.
  const sig = Buffer.from(r.text("Morse-2.0.8-win-x64.exe.sig"), "base64").toString("utf8").replace("version:2.0.8", "version:2.0.9");
  assert.throws(() => verifyUpdateSignature(r.bytes("Morse-2.0.8-win-x64.exe"), Buffer.from(sig).toString("base64"), r.key.pubkey), /trusted comment was changed/);
  // Plain minisign (not prehashed) signatures verify too, as minisign allows.
  assert.equal(verifyUpdateSignature(Buffer.from("x"), r.key.signature(Buffer.from("x"), { version: "1.2.3", prehashed: false }), r.key.pubkey), "1.2.3");
  assert.throws(() => tauriFeed({ version, base: "http://example.com", entries: [] }), /https/);
  assert.throws(() => tauriFeed({ version, base: "https://example.com", entries: [] }), /no signed packages/);
  assert.throws(() => tauriFeed({ version, base: "https://example.com", entries: [{ file: "Morse-2.0.8-win-x64.exe", signature: "bm90IGEgc2lnbmF0dXJl" }] }), /isn't a minisign signature/);
});

test("the Electron feeds: what electron-updater reads to move a 2.0.7 app to the new packages", () => {
  const bytes = Buffer.from("zip bytes");
  const yml = electronFeed({ version: "2.0.8", files: [{ name: "Morse-2.0.8-mac-arm64.zip", sha512: sha512(bytes), size: bytes.length }, { name: "Morse-2.0.8-mac-x64.zip", sha512: sha512(Buffer.from("x")), size: 1 }], releaseDate: "2026-12-16T00:00:00.000Z" });
  assert.equal(yml, [
    "version: 2.0.8", "files:",
    `  - url: Morse-2.0.8-mac-arm64.zip`, `    sha512: ${sha512(bytes)}`, `    size: ${bytes.length}`,
    `  - url: Morse-2.0.8-mac-x64.zip`, `    sha512: ${sha512(Buffer.from("x"))}`, "    size: 1",
    "path: Morse-2.0.8-mac-arm64.zip", `sha512: ${sha512(bytes)}`, "releaseDate: '2026-12-16T00:00:00.000Z'", "",
  ].join("\n"));
  assert.equal(Buffer.from(sha512(bytes), "base64").length, 64);
  assert.throws(() => electronFeed({ version: "2.0.8", files: [] }), /at least one/);
  assert.throws(() => electronFeed({ version: "2.0.8", files: [{ name: "a b.zip", sha512: sha512(bytes), size: 1 }] }), /plain file name/);
  assert.throws(() => electronFeed({ version: "2.0.8", files: [{ name: "a.zip", sha512: "abc", size: 1 }] }), /SHA-512/);
  assert.throws(() => electronFeed({ version: "v2.0.8", files: [{ name: "a.zip", sha512: sha512(bytes), size: 1 }] }), /release version/);
});

test("SHA256SUMS lists each package in the format shasum -c reads, without the signatures", () => {
  const sums = sha256sums(["Morse-2.0.1-mac-arm64.zip", "Morse-2.0.1-win-x64.exe", "Morse-2.0.1-win-x64.exe.sig"], (f) => Buffer.from(f === "Morse-2.0.1-mac-arm64.zip" ? "abc" : "def"));
  assert.equal(sums, "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad  Morse-2.0.1-mac-arm64.zip\ncb8379ac2098aa165029e3938a51da0bcecfc008fd6795f401178647f96c5b34  Morse-2.0.1-win-x64.exe\n");
});

test("the release notes are the version's part of CHANGELOG.md", () => {
  const changelog = "# Changelog\n\n## Unreleased\n\n- next\n\n## 2.0.10 (2026-12-20)\n\n- ten\n\n## 2.0.1 (2026-12-15)\n\n- **Faster.** It is.\n- Fixed a thing.\n\n## 2.0.0\n\n- old\n";
  assert.equal(notesFor(changelog, "2.0.1"), "- **Faster.** It is.\n- Fixed a thing.");
  assert.equal(notesFor(changelog, "2.0.10"), "- ten");
  assert.equal(notesFor(changelog, "2.0.0"), "- old");
  assert.equal(notesFor(changelog, "2.0.5"), "Morse 2.0.5.");
  assert.equal(notesFor("## 2.0.5\n\n", "2.0.5"), "Morse 2.0.5.");
});

test("only the publish job can write to the repository, and it publishes through scripts/publish-release.mjs", () => {
  const workflow = read(".github", "workflows", "release.yml");
  const publish = workflow.slice(workflow.indexOf("\n  publish:"));
  assert.match(publish, /permissions:\n {6}contents: write/);
  assert.match(publish, /GH_TOKEN: \$\{\{ github\.token \}\}/);
  assert.match(publish, /node app\/scripts\/publish-release\.mjs release/);
  assert.match(publish, /latest\.json/, "the check after publishing reads the host's feed too");
  assert.equal((workflow.match(/contents: write/g) || []).length, 1, "no other job writes");
  assert.doesNotMatch(workflow, /FEED_S3|aws s3|upload-feed/);
});

test("Windows signing: the certificate's password reaches PowerShell through the environment, a bad one stops the build, and only the installer is signed, after the build", () => {
  assert.equal(windowsCertificate({}), null, "no WIN_CSC_LINK: unsigned");
  assert.throws(() => windowsCertificate({ WIN_CSC_LINK: "eA==" }), /WIN_CSC_KEY_PASSWORD/);
  const calls = [];
  const thumb = "A".repeat(40);
  const runPs = (script, env) => {
    calls.push({ script, env, pfx: env.MORSE_PFX_PATH && readFileSync(env.MORSE_PFX_PATH, "utf8") });
    return script.includes("Import-PfxCertificate") ? `noise\r\n${thumb}\r\n` : "";
  };
  assert.equal(windowsCertificate({ WIN_CSC_LINK: Buffer.from("pfx bytes").toString("base64"), WIN_CSC_KEY_PASSWORD: "p'; Remove-Item C:\\ #" }, runPs), thumb);
  assert.equal(calls[0].pfx, "pfx bytes");
  assert.ok(!calls[0].script.includes("Remove-Item") && calls[0].script.includes("$env:MORSE_PFX_PASSWORD"), "the password is never in the script");
  assert.ok(!/-Exportable/.test(calls[0].script), "the key is imported as not exportable");
  assert.equal(calls[0].env.MORSE_PFX_PASSWORD, "p'; Remove-Item C:\\ #");
  assert.ok(!existsSync(calls[0].env.MORSE_PFX_PATH), "the .pfx is deleted after the import");
  assert.throws(() => windowsCertificate({ WIN_CSC_LINK: "eA==", WIN_CSC_KEY_PASSWORD: "x" }, () => "Import-PfxCertificate: The password is wrong"), /couldn't import WIN_CSC_LINK/);
  assert.deepEqual(signtoolArgs(thumb, "C:\\r\\Morse.exe"), ["sign", "/sha1", thumb, "/fd", "sha256", "/tr", "http://timestamp.digicert.com", "/td", "sha256", "C:\\r\\Morse.exe"]);
  // The newest Windows SDK's signtool.
  const kits = path.join("C:\\PF86", "Windows Kits", "10", "bin");
  const have = new Set([path.join(kits, "10.0.19041.0", "x64", "signtool.exe"), path.join(kits, "10.0.22621.0", "x64", "signtool.exe")]);
  assert.equal(findSigntool({ "ProgramFiles(x86)": "C:\\PF86" }, { exists: (f) => have.has(f), list: () => ["10.0.19041.0", "10.0.22621.0", "10.0.26100.0", "x64"] }), path.join(kits, "10.0.22621.0", "x64", "signtool.exe"));
  assert.throws(() => findSigntool({ "ProgramFiles(x86)": "C:\\PF86" }, { exists: () => false, list: () => [] }), /no signtool\.exe/);

  // signWindows: signs the installer, checks it, takes the certificate out, then writes latest.yml from the signed bytes.
  const dir = mkdtempSync(path.join(os.tmpdir(), "morse-winsign-test-"));
  try {
    const exe = path.join(dir, names.winExe("2.0.8"));
    writeFileSync(exe, "an installer");
    calls.length = 0;
    const signed = [];
    const sign = (tool, args) => { signed.push([tool, ...args]); if (args[0] === "sign") writeFileSync(exe, "an installer, signed"); };
    signWindows(dir, "2.0.8", { WIN_CSC_LINK: Buffer.from("pfx").toString("base64"), WIN_CSC_KEY_PASSWORD: "pw" }, { runPs, sign, signtool: () => "signtool.exe" });
    assert.deepEqual(signed.map((c) => c[1]), ["sign", "verify"]);
    assert.ok(calls.at(-1).script.includes("-DeleteKey") && calls.at(-1).env.MORSE_THUMBPRINT === thumb, "the certificate is removed from the store");
    assert.match(readFileSync(path.join(dir, "latest.yml"), "utf8"), new RegExp(`sha512: ${sha512(Buffer.from("an installer, signed")).replace(/[+/]/g, "\\$&")}`), "the feed hashes the signed installer");
    // A failed signature still takes the certificate out, and stops.
    calls.length = 0;
    assert.throws(() => signWindows(dir, "2.0.8", { WIN_CSC_LINK: "cGZ4", WIN_CSC_KEY_PASSWORD: "pw" }, { runPs, sign: () => { throw new Error("SignTool Error"); }, signtool: () => "signtool.exe" }), /SignTool Error/);
    assert.ok(calls.at(-1).script.includes("-DeleteKey"));
    // No certificate: unsigned, and the feed is still written.
    rmSync(path.join(dir, "latest.yml"));
    signWindows(dir, "2.0.8", {}, { runPs: () => { throw new Error("no PowerShell needed"); }, sign: () => { throw new Error("not signed"); } });
    assert.ok(existsSync(path.join(dir, "latest.yml")));
    assert.throws(() => signWindows(dir, "2.0.9", {}), /no Morse-2\.0\.9-win-x64\.exe/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("no build step sees a signing secret: release.mjs hands every program it starts an environment without them", () => {
  const env = {
    PATH: "/bin", HOME: "/home/x", CI: "true", MORSE_SUPABASE_URL: "https://a", MORSE_SUPABASE_ANON_KEY: "public", MORSE_CLOUD_URL: "https://c", CARGO_HOME: "/c",
    TAURI_SIGNING_PRIVATE_KEY: "k", TAURI_SIGNING_PRIVATE_KEY_PASSWORD: "p", MORSE_MAC_SIGN_P12: "p12", MORSE_MAC_SIGN_PASSWORD: "p", CSC_LINK: "l", CSC_KEY_PASSWORD: "p",
    MAC_CSC_LINK: "l", WIN_CSC_LINK: "l", WIN_CSC_KEY_PASSWORD: "p", APPLE_ID: "a@b", APPLE_APP_SPECIFIC_PASSWORD: "p", APPLE_TEAM_ID: "T", APPLE_PASSWORD: "p",
    GH_TOKEN: "t", GITHUB_TOKEN: "t", ACTIONS_RUNTIME_TOKEN: "t", ACTIONS_ID_TOKEN_REQUEST_TOKEN: "t", NPM_TOKEN: "t", SOME_SECRET: "s", OTHER_PRIVATE_KEY: "k",
  };
  assert.deepEqual(Object.keys(buildEnv(env)).sort(), ["CARGO_HOME", "CI", "HOME", "MORSE_CLOUD_URL", "MORSE_SUPABASE_ANON_KEY", "MORSE_SUPABASE_URL", "PATH"]);
  for (const k of Object.keys(env)) assert.equal(isSecretName(k), !Object.keys(buildEnv(env)).includes(k), k);
  // The signer gets the update key and nothing else that's secret.
  assert.deepEqual(signerEnv(env), { PATH: "/bin", HOME: "/home/x", TAURI_SIGNING_PRIVATE_KEY: "k", TAURI_SIGNING_PRIVATE_KEY_PASSWORD: "p" });
  assert.equal(signerEnv({ TAURI_SIGNING_PRIVATE_KEY: "k" }).TAURI_SIGNING_PRIVATE_KEY_PASSWORD, "", "a key without a password");
  // Every program release.mjs starts gets an env: never this process's own, secrets included.
  const release = read("app", "scripts", "release.mjs");
  const tauriCalls = [...release.matchAll(/(?<!function )\btauri\(([^;]*)\);/g)].map((m) => m[1]);
  assert.ok(tauriCalls.length >= 4);
  for (const c of tauriCalls) assert.match(c, /buildEnv\(\)|signerEnv\(env\)/, `tauri(${c})`);
  assert.match(release, /run\(process\.execPath, \[path\.join\(HERE, "stage\.mjs"\)\], \{ cwd: APP, env: buildEnv\(\) \}\)/, "the stage (bun install, bun build) runs without them");
  assert.match(release, /"--test", "--test-reporter=dot", \.\.\.files\], \{ cwd: work, env: \{ \.\.\.buildEnv\(\), MORSE_HOME/, "and so do the stage's tests");
  assert.match(release, /function tauri\(args, env\) \{\n\s+const \[cmd, argv\] = cliFor\(args\);\n\s+execFileSync\(cmd, argv, \{ cwd: HOST, stdio: "inherit", env \}\);/);
});

test("signUpdates signs every update package of this version in the folder, and nothing else", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "morse-sigs-test-"));
  try {
    for (const f of [names.macUpdate("2.0.8", "arm64"), names.macUpdate("2.0.8", "x64"), names.winExe("2.0.8"), names.linuxAppImage("2.0.8"), names.macZip("2.0.8", "arm64"), names.macApp("2.0.8", "arm64"), "latest.yml"]) writeFileSync(path.join(dir, f), "x");
    const signed = [];
    signUpdates(dir, "2.0.8", { TAURI_SIGNING_PRIVATE_KEY: "k" }, (file, version) => signed.push([path.basename(file), version]));
    assert.deepEqual(signed, [["Morse-2.0.8-linux-x86_64.AppImage", "2.0.8"], ["Morse-2.0.8-mac-arm64.app.tar.gz", "2.0.8"], ["Morse-2.0.8-mac-x64.app.tar.gz", "2.0.8"], ["Morse-2.0.8-win-x64.exe", "2.0.8"]]);
    assert.throws(() => signUpdates(dir, "2.0.9", {}, () => {}), /isn't from 2\.0\.9/);
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir);
    assert.throws(() => signUpdates(dir, "2.0.8", {}, () => {}), /no update packages/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("packageMac: the app the build left, signed, then the zip, the dmg, the update archive and latest-mac.yml", { skip: process.platform !== "darwin" && "macOS only (codesign, ditto, hdiutil)" }, async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "morse-macpkg-test-"));
  try {
    // A minimal Morse.app, tarred as release.mjs build leaves it.
    const work = path.join(dir, "built");
    const contents = path.join(work, "Morse.app", "Contents");
    mkdirSync(path.join(contents, "MacOS"), { recursive: true });
    writeFileSync(path.join(contents, "Info.plist"), '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict><key>CFBundleExecutable</key><string>Morse</string><key>CFBundleIdentifier</key><string>app.morse.desktop</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>\n');
    execFileSync("/bin/cp", ["/usr/bin/true", path.join(contents, "MacOS", "Morse")]);
    const out = path.join(dir, "release");
    mkdirSync(out);
    execFileSync("/usr/bin/tar", ["-cf", path.join(out, names.macApp("9.8.7", "arm64")), "-C", work, "Morse.app"]);
    // No certificate in this environment: ad-hoc, as a build-only run.
    await packageMac(out, "9.8.7", { PATH: process.env.PATH });
    const files = readdirSync(out).sort();
    assert.deepEqual(files, ["Morse-9.8.7-mac-arm64.app.tar", "Morse-9.8.7-mac-arm64.app.tar.gz", "Morse-9.8.7-mac-arm64.dmg", "Morse-9.8.7-mac-arm64.zip", "latest-mac.yml"]);
    const yml = readFileSync(path.join(out, "latest-mac.yml"), "utf8");
    assert.match(yml, /^version: 9\.8\.7$/m);
    assert.ok(yml.includes(`sha512: ${sha512(readFileSync(path.join(out, "Morse-9.8.7-mac-arm64.zip")))}`));
    // The update archive holds the signed app.
    const check = path.join(dir, "check");
    mkdirSync(check);
    execFileSync("/usr/bin/tar", ["-xzf", path.join(out, "Morse-9.8.7-mac-arm64.app.tar.gz"), "-C", check]);
    execFileSync("/usr/bin/codesign", ["--verify", "--strict", path.join(check, "Morse.app")]);
    await assert.rejects(packageMac(check, "9.8.7", {}), /no Morse-9\.8\.7-mac-<arch>\.app\.tar/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// The pinned Tauri CLI (app/bun.lock) signs with a key made here for
// this test, and publish-release.mjs's check accepts exactly that signature.
const cli = (() => { try { return createRequire(path.join(APP, "package.json")).resolve("@tauri-apps/cli/tauri.js"); } catch { return null; } })();
test("release.mjs signs an update package with the Tauri CLI: bound to its version, checked by publish-release.mjs", { skip: !cli && "the Tauri CLI isn't installed (bun install in app/)" }, () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "morse-sign-test-"));
  try {
    execFileSync(process.execPath, [cli, "signer", "generate", "--ci", "-p", "", "-w", path.join(dir, "test.key")], { stdio: "ignore" });
    const env = { PATH: process.env.PATH, HOME: process.env.HOME, TAURI_SIGNING_PRIVATE_KEY: readFileSync(path.join(dir, "test.key"), "utf8"), TAURI_SIGNING_PRIVATE_KEY_PASSWORD: "" };
    rmSync(path.join(dir, "test.key"));
    const file = path.join(dir, names.winExe("2.0.8"));
    writeFileSync(file, "an installer");
    signUpdate(file, "2.0.8", env);
    const pubkey = readFileSync(path.join(dir, "test.key.pub"), "utf8");
    assert.equal(verifyUpdateSignature(readFileSync(file), readFileSync(`${file}.sig`, "utf8"), pubkey), "2.0.8");
    assert.throws(() => signUpdate(file, "2.0.8", { PATH: process.env.PATH }), /TAURI_SIGNING_PRIVATE_KEY isn't set/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---------------------------------------------------------------------------
// The workflow: who holds which secret, and when it publishes

// Each job's text, by name.
function jobs(workflow) {
  const body = workflow.slice(workflow.indexOf("\njobs:\n") + 7);
  const out = {};
  const re = /^ {2}([a-z][a-z-]*):\n/gm;
  const heads = [...body.matchAll(re)];
  heads.forEach((m, i) => { out[m[1]] = body.slice(m.index, i + 1 < heads.length ? heads[i + 1].index : body.length); });
  return out;
}

test("the workflow: the build holds no secret, each signing secret reaches only the job that signs with it, and every action is pinned to a commit", () => {
  const workflow = read(".github", "workflows", "release.yml");
  const j = jobs(workflow);
  assert.deepEqual(Object.keys(j), ["check", "build", "mac", "windows", "sign", "publish"]);
  assert.doesNotMatch(j.build, /secrets\./, "the build job runs every build dependency's code: no secret in it");
  assert.doesNotMatch(j.check, /secrets\./);
  const holders = (name) => Object.entries(j).filter(([, text]) => new RegExp(`secrets\\.${name}\\b`).test(text)).map(([k]) => k);
  for (const name of ["TAURI_SIGNING_PRIVATE_KEY", "TAURI_SIGNING_PRIVATE_KEY_PASSWORD"]) assert.deepEqual(holders(name), ["sign"], name);
  for (const name of ["MORSE_MAC_SIGN_P12", "MORSE_MAC_SIGN_PASSWORD", "MAC_CSC_LINK", "MAC_CSC_KEY_PASSWORD", "APPLE_ID", "APPLE_APP_SPECIFIC_PASSWORD", "APPLE_TEAM_ID"]) assert.deepEqual(holders(name), ["mac"], name);
  for (const name of ["WIN_CSC_LINK", "WIN_CSC_KEY_PASSWORD"]) assert.deepEqual(holders(name), ["windows"], name);
  // Those jobs run only for a run that publishes, in the release environment
  // (its reviewer approves each, on the environment that holds the secrets).
  for (const name of ["mac", "windows", "sign", "publish"]) {
    assert.match(j[name], /\n {4}if: needs\.check\.outputs\.publish == 'true'\n/, name);
    assert.match(j[name], /\n {4}environment: release\n/, name);
  }
  // Each Mac chip builds on its own machine, at the same time, and one signing
  // job takes both apps (it writes the one latest-mac.yml naming both zips).
  assert.match(j.build, /- \{ os: macos-latest, arch: arm64 \}\n\s+- \{ os: macos-latest, arch: x64 \}/);
  assert.match(j.build, /MORSE_BUILD_ARCH: \$\{\{ matrix\.arch \}\}\n\s+run: bun run release build\n/);
  // The signing machine compiles nothing, so it is the kind GitHub has free far more often.
  assert.match(j.mac, /\n {4}runs-on: macos-15\n/);
  for (const arch of ["arm64", "x64"]) assert.match(j.mac, new RegExp(`name: app-\\$\\{\\{ needs\\.check\\.outputs\\.version \\}\\}-macOS-${arch}\\n\\s+path: app/dist/release\\n`), arch);
  assert.doesNotMatch(j.mac, /^\s+pattern:/m, "the signer takes the Mac apps by exact name, never a pattern");
  // Signing machines run no build: no cargo, no Rust. Only the update signer
  // installs anything: app/'s lock (the Tauri CLI), with bun, once, no scripts,
  // through an empty cache of its own. The others don't even have bun.
  for (const name of ["mac", "windows", "sign", "publish"]) assert.doesNotMatch(j[name], /cargo|rust-toolchain|run release|release\.mjs build/, name);
  for (const name of ["mac", "windows", "publish"]) assert.doesNotMatch(j[name], /setup-bun|\bbunx?\b|npm (ci|install)/, name);
  assert.doesNotMatch(j.sign, /npm (ci|install)|bunx|bun (add|run)/);
  assert.equal((j.sign.match(/bun install/g) || []).length, 1, "the signer's one install");
  assert.match(j.sign, /working-directory: app\n\s+env:\n\s+BUN_INSTALL_CACHE_DIR: \$\{\{ runner\.temp \}\}\/bun-cache\n\s+run: bun install --frozen-lockfile --ignore-scripts\n/);
  assert.match(j.sign, /run: node scripts\/release\.mjs sign-updates/);
  assert.deepEqual(Object.keys(JSON.parse(read("app", "package.json")).devDependencies), ["@tauri-apps/cli"], "app/'s lock holds only the Tauri CLI");
  assert.match(j.mac, /run: node scripts\/release\.mjs package-mac/);
  assert.match(j.windows, /run: node scripts\/release\.mjs sign-windows/);
  assert.match(j.build, /working-directory: app\n\s+env:\n\s+BUN_INSTALL_CACHE_DIR: \$\{\{ runner\.temp \}\}\/bun-cache\n\s+run: bun install --frozen-lockfile --ignore-scripts\n/);
  assert.match(j.build, /run: bun run release build\n/);
  // Pinned actions, credentials not left on disk, no shared build cache.
  const uses = [...workflow.matchAll(/^\s*(?:-\s+)?uses:\s*(.+)$/gm)].map((m) => m[1].trim());
  assert.ok(uses.length >= 10);
  for (const u of uses) assert.match(u, /^[\w.-]+\/[\w.-]+@[0-9a-f]{40} # \S+/, `${u} is pinned to a commit, its tag in a comment`);
  assert.equal((workflow.match(/uses: actions\/checkout@/g) || []).length, (workflow.match(/persist-credentials: false/g) || []).length, "no checkout leaves the token in .git/config");
  assert.doesNotMatch(workflow, /rust-cache|cache: (npm|bun)/, "a release is built without a cache another run could have written");
  // Bun: one exact version, its own download cache off, and every install
  // from the lock alone, through an empty cache (bun trusts what's already in one).
  const bunSetups = [...workflow.matchAll(/uses: oven-sh\/setup-bun@[0-9a-f]{40} # \S+\n\s+with:\n\s+bun-version: (\S+)\n\s+no-cache: true\n/g)];
  assert.equal(bunSetups.length, (workflow.match(/oven-sh\/setup-bun@/g) || []).length, "every setup-bun pins its version and skips its cache");
  assert.deepEqual([...new Set(bunSetups.map((m) => m[1]))].length, 1, "one Bun everywhere");
  assert.match(bunSetups[0][1], /^\d+\.\d+\.\d+$/);
  const installs = [...workflow.matchAll(/run: bun install[^\n]*/g)].map((m) => m[0]);
  assert.ok(installs.length >= 2);
  for (const i of installs) assert.equal(i, "run: bun install --frozen-lockfile --ignore-scripts");
  assert.equal((workflow.match(/BUN_INSTALL_CACHE_DIR: \$\{\{ runner\.temp \}\}\/bun-cache\n/g) || []).length, installs.length, "each install through an empty cache");
  assert.doesNotMatch(workflow, /npm (ci|install)|npx /, "npm installs nothing here");
});

test("only the tagged commit is published: checked before anything is signed, and again just before publishing", () => {
  const workflow = read(".github", "workflows", "release.yml");
  const j = jobs(workflow);
  assert.match(j.check, /publish: \$\{\{ steps\.v\.outputs\.publish \}\}/);
  assert.match(j.publish, /git rev-parse "refs\/tags\/v\$VERSION\^\{commit\}"\)" = "\$\(git rev-parse "\$GITHUB_SHA\^\{commit\}"\)"/);
  assert.match(j.publish, /node app\/scripts\/publish-release\.mjs release/);
  // publish-release.mjs checks it once more, against GitHub's tag.
  const sha = (c) => c.repeat(40);
  assert.doesNotThrow(() => checkTagCommit("v2.0.8", sha("a"), sha("a")));
  assert.throws(() => checkTagCommit("v2.0.8", sha("a"), sha("b")), /v2\.0\.8 points at aaaaaaaaaaaa, but this release was built from bbbbbbbbbbbb/);
  assert.throws(() => checkTagCommit("v2.0.8", "", sha("b")), /isn't on GitHub: push it first/);
  const publish = read("app", "scripts", "publish-release.mjs");
  assert.match(publish, /checkTagCommit\(tag, tagCommitOnGitHub\(tag\), git\(\["rev-parse", `\$\{process\.env\.GITHUB_SHA \|\| "HEAD"\}\^\{commit\}`\]\)\);\n\s+const was = existing\(tag\);/, "before the release is made");
  // An older build, turned down or not, never becomes the latest release.
  for (const [v, latest] of [["2.1.31", "v2.1.30"], ["2.2.0", "v2.1.99"], ["3.0.0", "v2.9.9"], ["2.1.10", "v2.1.9"], ["2.0.8", ""]]) assert.doesNotThrow(() => checkNewer(v, latest), v);
  for (const [v, latest] of [["2.1.30", "v2.1.31"], ["2.1.31", "v2.1.31"], ["2.1.9", "v2.1.10"], ["1.9.9", "v2.0.0"]]) assert.throws(() => checkNewer(v, latest), /isn't newer than the latest release/, v);
  assert.throws(() => checkNewer("2.1.31", "nightly"), /can't compare/);
  assert.match(publish, /checkNewer\(version, latestOnGitHub\(\)\);\n\s+if \(was\) gh\(/, "before anything is uploaded");
  assert.match(publish, /checkNewer\(version, latestOnGitHub\(\)\);\n\s+gh\(\["release", "edit", tag, "--draft=false", "--latest"\]\);/, "and right before it goes public");
  // gh runs without a shell, on Windows too.
  assert.doesNotMatch(publish, /shell:/);
  assert.match(publish, /process\.platform === "win32" \? "gh\.exe" : "gh"/);
});

// The check job's own script, run in a scratch repository with a remote
// holding the tag, for each kind of run.
test("the check job's script: publishes a run on v<version> at its commit; refuses a branch, another commit, another version", { skip: process.platform === "win32" && "bash" }, () => {
  const workflow = read(".github", "workflows", "release.yml");
  const check = jobs(workflow).check;
  const lines = check.slice(check.indexOf("        run: |\n") + "        run: |\n".length).split("\n");
  const script = [];
  for (const l of lines) { if (l && !l.startsWith("          ")) break; script.push(l.slice(10)); }
  const dir = mkdtempSync(path.join(os.tmpdir(), "morse-check-test-"));
  try {
    const g = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } }).trim();
    const origin = path.join(dir, "origin.git");
    const work = path.join(dir, "work");
    g(dir, "init", "-q", "--bare", origin);
    g(dir, "init", "-q", "-b", "main", work);
    mkdirSync(path.join(work, "app"));
    mkdirSync(path.join(work, "src", "service"), { recursive: true });
    writeFileSync(path.join(work, "app", "package.json"), JSON.stringify({ version: "2.0.8" }));
    writeFileSync(path.join(work, "src", "service", "version.js"), 'export const VERSION = "2.0.8";\n');
    g(work, "add", "-A"); g(work, "commit", "-qm", "a");
    const a = g(work, "rev-parse", "HEAD");
    g(work, "tag", "-a", "v2.0.8", "-m", "v2.0.8");
    g(work, "remote", "add", "origin", origin);
    g(work, "push", "-q", "origin", "main", "v2.0.8");
    writeFileSync(path.join(work, "x"), "later"); g(work, "add", "-A"); g(work, "commit", "-qm", "b");
    const b = g(work, "rev-parse", "HEAD");
    g(work, "tag", "-d", "v2.0.8");
    const runCheck = ({ head, sha = head, refType, refName, upload }) => {
      g(work, "checkout", "-q", head);
      const out = path.join(dir, "out");
      writeFileSync(out, "");
      try {
        execFileSync("/bin/bash", ["-e", "-c", script.join("\n")], { cwd: work, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { PATH: `${path.dirname(process.execPath)}:${process.env.PATH}`, HOME: dir, GIT_CONFIG_GLOBAL: "/dev/null", GITHUB_OUTPUT: out, GITHUB_SHA: sha, GITHUB_REF_TYPE: refType, GITHUB_REF_NAME: refName, UPLOAD: String(upload), MORSE_SUPABASE_URL: "https://a", MORSE_CLOUD_URL: "https://c", MORSE_SUPABASE_ANON_KEY: "k" } });
        return Object.fromEntries(readFileSync(out, "utf8").trim().split("\n").map((l) => l.split("=")));
      } catch (e) { return { error: String(e.stdout).match(/::error::(.*)/)?.[1] || String(e.stderr) }; }
    };
    // A tag push of v2.0.8 at its commit: publish.
    assert.deepEqual(runCheck({ head: a, refType: "tag", refName: "v2.0.8", upload: true }), { version: "2.0.8", publish: "true" });
    // By hand, on a branch: builds, never publishes; asking to publish is an error.
    assert.deepEqual(runCheck({ head: b, refType: "branch", refName: "main", upload: false }), { version: "2.0.8", publish: "false" });
    assert.match(runCheck({ head: b, refType: "branch", refName: "main", upload: true }).error, /publishing needs a run on the tag v2\.0\.8 \(this one is on branch main\)/);
    // The tag says v2.0.8 but this run is for another commit (the tag moved, or a hand-made ref).
    assert.match(runCheck({ head: b, refType: "tag", refName: "v2.0.8", upload: true }).error, new RegExp(`v2\\.0\\.8 is ${a}, but this run is for ${b}`));
    assert.match(runCheck({ head: a, sha: b, refType: "tag", refName: "v2.0.8", upload: true }).error, /but this run is for/);
    // Another version's tag.
    assert.match(runCheck({ head: a, refType: "tag", refName: "v2.0.9", upload: true }).error, /tag v2\.0\.9 isn't v2\.0\.8/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the disk image is tried again when it fails, and a failure that stays ends the release", async () => {
  const said = [];
  const opts = { wait: 1, log: (m) => said.push(m) };
  let n = 0;
  assert.equal(await retry("the disk image", () => { if (++n < 3) throw new Error("busy"); return "made"; }, opts), "made");
  assert.equal(n, 3);
  assert.equal(said.length, 2);
  assert.match(said[0], /the disk image failed \(try 1 of 4\).*busy/);
  n = 0;
  await assert.rejects(retry("the disk image", () => { n++; throw new Error("no space"); }, opts), /no space/);
  assert.equal(n, 4, "it stops trying");
  // hdiutil goes through it, and says why it failed.
  const line = read("app", "scripts", "release.mjs").split("\n").find((l) => l.includes('"/usr/bin/hdiutil"'));
  assert.match(line, /await retry\(/);
  assert.doesNotMatch(line, /-quiet/);
});
