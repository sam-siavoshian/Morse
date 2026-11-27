// Packaging and releasing (app/electron-builder.config.cjs, app/scripts/,
// .github/workflows/release.yml): the feed is one setting, no secret is in the
// repository, and a release never runs on a pull request.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { plan } from "../../app/scripts/upload-feed.mjs";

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

test("the update feed is MORSE_UPDATE_URL, a generic https folder; without it the package doesn't update itself", () => {
  const c = loadConfig({ MORSE_UPDATE_URL: "https://abc.supabase.co/storage/v1/object/public/releases/morse/" });
  assert.deepEqual(c.publish, [{ provider: "generic", url: "https://abc.supabase.co/storage/v1/object/public/releases/morse", channel: "latest" }]);
  assert.equal(loadConfig({ MORSE_UPDATE_URL: undefined }).publish, null);
  assert.throws(() => loadConfig({ MORSE_UPDATE_URL: "http://plain.example.com" }), /https/);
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
  for (const name of ["FEED_S3_SECRET_ACCESS_KEY", "FEED_S3_ACCESS_KEY_ID", "MAC_CSC_LINK", "MAC_CSC_KEY_PASSWORD", "APPLE_APP_SPECIFIC_PASSWORD", "WIN_CSC_LINK", "WIN_CSC_KEY_PASSWORD"]) {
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

test("the upload puts installers up before the latest*.yml that names them, and refuses a release missing a file", () => {
  const yml = { "latest-mac.yml": "version: 2.0.1\nfiles:\n  - url: Morse-2.0.1-mac-arm64.zip\n  - url: Morse-2.0.1-mac-x64.zip\npath: Morse-2.0.1-mac-arm64.zip\n", "latest.yml": "version: 2.0.1\nfiles:\n  - url: Morse-2.0.1-win-x64.exe\npath: Morse-2.0.1-win-x64.exe\n" };
  const files = ["builder-debug.yml", "Morse-2.0.1-mac-arm64.zip", "Morse-2.0.1-mac-x64.zip", "Morse-2.0.1-mac-arm64.dmg", "Morse-2.0.1-win-x64.exe", "Morse-2.0.1-win-x64.exe.blockmap", "latest-mac.yml", "latest.yml"];
  const p = plan(files, (f) => yml[f]);
  assert.deepEqual(p.feeds, ["latest-mac.yml", "latest.yml"]);
  assert.ok(!p.assets.includes("builder-debug.yml") && p.assets.length === 5);
  assert.throws(() => plan(files.filter((f) => f !== "Morse-2.0.1-mac-x64.zip"), (f) => yml[f]), /names Morse-2\.0\.1-mac-x64\.zip/);
  assert.throws(() => plan(["Morse.exe"], () => ""), /MORSE_UPDATE_URL/);
});
