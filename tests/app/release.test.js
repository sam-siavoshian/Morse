// Packaging and releasing (app/electron-builder.config.cjs, app/scripts/,
// .github/workflows/release.yml, site/install.*): apps update from the newest
// GitHub release, the install scripts download from it, no secret is in the
// repository, and a release never runs on a pull request.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { plan, sha256sums, notesFor } from "../../app/scripts/publish-release.mjs";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const require = createRequire(import.meta.url);
const CONFIG = path.join(ROOT, "app", "electron-builder.config.cjs");

function loadConfig(env) {
  const saved = { ...process.env };
  try {
    Object.assign(process.env, env);
    for (const k of Object.keys(env)) if (env[k] === undefined) delete process.env[k];
    delete require.cache[require.resolve(CONFIG)];
    return require(CONFIG);
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
}

const GITHUB_FEED = "https://github.com/sam-siavoshian/Morse/releases/latest/download";

test("apps update from the newest GitHub release; MORSE_UPDATE_URL points a build somewhere else", () => {
  for (const unset of [undefined, "", "  "]) {
    assert.deepEqual(loadConfig({ MORSE_UPDATE_URL: unset }).publish, [{ provider: "generic", url: GITHUB_FEED, channel: "latest" }]);
  }
  const c = loadConfig({ MORSE_UPDATE_URL: "https://abc.supabase.co/storage/v1/object/public/releases/morse/" });
  assert.deepEqual(c.publish, [{ provider: "generic", url: "https://abc.supabase.co/storage/v1/object/public/releases/morse", channel: "latest" }]);
  assert.throws(() => loadConfig({ MORSE_UPDATE_URL: "http://plain.example.com" }), /https/);
});

test("the install scripts, the release workflow and the app read the same releases", () => {
  const sh = readFileSync(path.join(ROOT, "site", "install.sh"), "utf8");
  const ps1 = readFileSync(path.join(ROOT, "site", "install.ps1"), "utf8");
  const workflow = readFileSync(path.join(ROOT, ".github", "workflows", "release.yml"), "utf8");
  assert.match(sh, /^REPO="https:\/\/github\.com\/sam-siavoshian\/Morse"$/m);
  assert.match(ps1, /\$repo = 'sam-siavoshian\/Morse'/);
  assert.ok(workflow.includes(`FEED: ${GITHUB_FEED}`));
  // The names the scripts look for are the names the packages are built with.
  const c = loadConfig({ MORSE_UPDATE_URL: undefined });
  assert.equal(c.artifactName, "Morse-${version}-${os}-${arch}.${ext}");
  for (const end of ["-mac-arm64.zip", "-mac-x64.zip", "-linux-x86_64.AppImage"]) assert.ok(sh.includes(`"${end}"`), `install.sh looks for ${end}`);
  assert.ok(ps1.includes('"Morse-$($t.Substring(1))-win-x64.exe"'), "install.ps1 looks for Morse-<version>-win-x64.exe");
  assert.deepEqual(c.win.target, [{ target: "nsis", arch: ["x64"] }]);
});

test("the packages: a dmg and a zip for Macs, NSIS for Windows, an AppImage for Linux", () => {
  const c = loadConfig({ MORSE_UPDATE_URL: "https://updates.example.com" });
  const targets = (os) => c[os].target.map((t) => t.target);
  assert.deepEqual(targets("mac"), ["dmg", "zip"]);
  assert.deepEqual(targets("win"), ["nsis"]);
  assert.deepEqual(targets("linux"), ["AppImage"]);
  assert.equal(c.mac.hardenedRuntime, true);
  assert.equal(c.asar, false, "the service and the Morse Backend run from real files");
  assert.equal(c.electronVersion, JSON.parse(readFileSync(path.join(ROOT, "app", "package.json"), "utf8")).devDependencies.electron);
  assert.equal(c.mac.notarize, false, "notarized only when the Apple ID settings are there");
  assert.equal(loadConfig({ MORSE_UPDATE_URL: "https://u.example.com", APPLE_ID: "a", APPLE_APP_SPECIFIC_PASSWORD: "b", APPLE_TEAM_ID: "c" }).mac.notarize, true);
});

test("no secret in the repository: signing and upload keys come from the environment or GitHub secrets", () => {
  const config = readFileSync(CONFIG, "utf8");
  const workflow = readFileSync(path.join(ROOT, ".github", "workflows", "release.yml"), "utf8");
  assert.doesNotMatch(config, /cscLink|certificatePassword|appleIdPassword|password:\s*["']/i);
  for (const name of ["MAC_CSC_LINK", "MAC_CSC_KEY_PASSWORD", "APPLE_APP_SPECIFIC_PASSWORD", "WIN_CSC_LINK", "WIN_CSC_KEY_PASSWORD"]) {
    assert.match(workflow, new RegExp(`secrets\\.${name}\\b`), `${name} comes from GitHub secrets`);
  }
  // Every value given to a key-like variable is a secrets reference.
  for (const m of workflow.matchAll(/^\s*([A-Z_]*(?:PASSWORD|SECRET|_LINK|ACCESS_KEY_ID|APPLE_ID|TEAM_ID)[A-Z_]*):\s*(.+)$/gm)) {
    assert.match(m[2], /secrets\./, `${m[1]} is set from a secret, not written here`);
  }
});

test("the release workflow runs on a version tag or by hand, never on a pull request", () => {
  const workflow = readFileSync(path.join(ROOT, ".github", "workflows", "release.yml"), "utf8");
  const on = workflow.slice(workflow.indexOf("\non:"), workflow.indexOf("\npermissions:"));
  assert.doesNotMatch(on, /pull_request/);
  assert.match(on, /tags: \["v\*\.\*\.\*"\]/);
  assert.match(on, /workflow_dispatch/);
  assert.match(workflow, /permissions:\n {2}contents: read/);
});

test("a release publishes every file its latest*.yml names, all of one version, or nothing", () => {
  const yml = { "latest-mac.yml": "version: 2.0.1\nfiles:\n  - url: Morse-2.0.1-mac-arm64.zip\n  - url: Morse-2.0.1-mac-x64.zip\npath: Morse-2.0.1-mac-arm64.zip\n", "latest.yml": "version: 2.0.1\nfiles:\n  - url: Morse-2.0.1-win-x64.exe\npath: Morse-2.0.1-win-x64.exe\n" };
  const files = ["builder-debug.yml", "Morse-2.0.1-mac-arm64.zip", "Morse-2.0.1-mac-x64.zip", "Morse-2.0.1-mac-arm64.dmg", "Morse-2.0.1-win-x64.exe", "Morse-2.0.1-win-x64.exe.blockmap", "latest-mac.yml", "latest.yml"];
  const p = plan(files, (f) => yml[f]);
  assert.deepEqual(p.feeds, ["latest-mac.yml", "latest.yml"]);
  assert.equal(p.version, "2.0.1");
  assert.equal(p.tag, "v2.0.1");
  assert.ok(!p.assets.includes("builder-debug.yml") && p.assets.length === 5);
  assert.throws(() => plan(files.filter((f) => f !== "Morse-2.0.1-mac-x64.zip"), (f) => yml[f]), /names Morse-2\.0\.1-mac-x64\.zip/);
  assert.throws(() => plan(["Morse.exe"], () => ""), /no latest\*\.yml/);
  assert.throws(() => plan(files, (f) => (f === "latest.yml" ? yml[f].replace("2.0.1", "2.0.2") : yml[f])), /different versions/);
  assert.throws(() => plan(["latest.yml"], () => "files: []\n"), /no version/);
  assert.throws(() => plan(["latest.yml"], () => "version: 2.0.1-beta.1\n"), /isn't a release version/);
});

test("SHA256SUMS lists each package in the format shasum -c reads, without the blockmaps", () => {
  const sums = sha256sums(["Morse-2.0.1-mac-arm64.zip", "Morse-2.0.1-win-x64.exe", "Morse-2.0.1-win-x64.exe.blockmap"], (f) => Buffer.from(f === "Morse-2.0.1-mac-arm64.zip" ? "abc" : "def"));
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
  const workflow = readFileSync(path.join(ROOT, ".github", "workflows", "release.yml"), "utf8");
  const publish = workflow.slice(workflow.indexOf("\n  publish:"));
  assert.match(publish, /permissions:\n {6}contents: write/);
  assert.match(publish, /GH_TOKEN: \$\{\{ github\.token \}\}/);
  assert.match(publish, /node app\/scripts\/publish-release\.mjs release/);
  assert.equal((workflow.match(/contents: write/g) || []).length, 1, "no other job writes");
  assert.doesNotMatch(workflow, /FEED_S3|aws s3|upload-feed/);
});
