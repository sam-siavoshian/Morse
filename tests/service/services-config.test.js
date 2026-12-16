// Where a downloaded copy of Morse finds its online services: the package's
// config/services.json (written at release), with the environment winning.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { tempDir } from "../helpers/home.js";
import { readServices, applyServices, serviceUrl, anonKey, SERVICES_FILE } from "../../src/shared/services.js";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const ANON = "eyJhbGciOiJIUzI1NiJ9.eyJyb2xlIjoiYW5vbiJ9.c2lnbmF0dXJl";
const file = (o) => { const f = path.join(tempDir("svc-"), "services.json"); writeFileSync(f, typeof o === "string" ? o : JSON.stringify(o)); return f; };

test("a package's config/services.json is read when the environment says nothing", () => {
  const f = file({ supabaseUrl: "https://abc.supabase.co/", supabaseAnonKey: ANON, cloudUrl: "https://x.lambda-url.us-east-1.on.aws" });
  const env = {};
  const got = applyServices({ env, file: f });
  assert.deepEqual(got, { supabaseUrl: "https://abc.supabase.co", supabaseAnonKey: ANON, cloudUrl: "https://x.lambda-url.us-east-1.on.aws" });
  assert.deepEqual(env, { SUPABASE_URL: "https://abc.supabase.co", SUPABASE_ANON_KEY: ANON, MORSE_CLOUD_URL: "https://x.lambda-url.us-east-1.on.aws" });
});

test("the environment wins (development), and local http is allowed only for this computer", () => {
  const f = file({ supabaseUrl: "https://abc.supabase.co", supabaseAnonKey: ANON, cloudUrl: "https://prod.example" });
  const env = { SUPABASE_URL: "http://127.0.0.1:54321", MORSE_CLOUD_URL: "http://localhost:8790" };
  applyServices({ env, file: f });
  assert.equal(env.SUPABASE_URL, "http://127.0.0.1:54321");
  assert.equal(env.MORSE_CLOUD_URL, "http://localhost:8790");
  assert.equal(env.SUPABASE_ANON_KEY, ANON, "what the environment doesn't set comes from the file");
});

test("anything that isn't an https address or a one-token key is left out, with a line in the log", () => {
  for (const bad of ["http://evil.example", "ftp://x", "javascript:alert(1)", "https://user:pw@x.example", "https://x.example/?redirect=y", "not a url", "", 7]) assert.equal(serviceUrl(bad), null, String(bad));
  for (const bad of ["has space key 1234567890", "short", "a".repeat(5000), "key\nnewline-1234567890", null]) assert.equal(anonKey(bad), null, String(bad));
  const lines = [];
  const f = file({ supabaseUrl: "http://evil.example", supabaseAnonKey: "two words here 1234567890", cloudUrl: "https://ok.example" });
  const env = { MORSE_CLOUD_URL: "http://attacker.example" };
  const got = applyServices({ env, file: f, log: (...a) => lines.push(a.join(" ")) });
  assert.deepEqual(got, { supabaseUrl: null, supabaseAnonKey: null, cloudUrl: null });
  assert.equal(env.MORSE_CLOUD_URL, undefined, "a bad value isn't left for anything to use");
  assert.equal(lines.length, 3, lines.join("\n"));
  assert.ok(lines.every((l) => !l.includes("evil") && !l.includes("attacker")), "the log names what was wrong, not the value");
});

test("no file, or a broken one: nothing set, nothing thrown", () => {
  assert.deepEqual(readServices({ env: {}, file: path.join(tempDir("svc-"), "missing.json") }), { supabaseUrl: null, supabaseAnonKey: null, cloudUrl: null });
  const lines = [];
  assert.deepEqual(readServices({ env: {}, file: file("{not json"), log: (...a) => lines.push(a.join(" ")) }), { supabaseUrl: null, supabaseAnonKey: null, cloudUrl: null });
  assert.equal(lines.length, 1);
});

test("the package carries it: stage writes it from the release's variables, the release refuses to ship without them", () => {
  assert.equal(SERVICES_FILE, path.join(ROOT, "config", "services.json"));
  const stage = readFileSync(path.join(ROOT, "app", "scripts", "stage.mjs"), "utf8");
  assert.match(stage, /MORSE_SUPABASE_URL/);
  assert.match(stage, /MORSE_SUPABASE_ANON_KEY/);
  assert.match(stage, /MORSE_CLOUD_URL/);
  assert.match(stage, /config", "services\.json"/);
  const release = readFileSync(path.join(ROOT, ".github", "workflows", "release.yml"), "utf8");
  for (const v of ["MORSE_SUPABASE_URL", "MORSE_SUPABASE_ANON_KEY", "MORSE_CLOUD_URL"]) assert.match(release, new RegExp(`${v}: \\$\\{\\{ vars\\.${v} \\}\\}`), v);
  assert.match(release, /set the \$v variable to its https:\/\/ address/);
  const daemon = readFileSync(path.join(ROOT, "src", "service", "index.js"), "utf8");
  assert.match(daemon, /applyServices\(\{ log: logger \}\)/, "the daemon reads it, however it was started");
});

// The release builds on Windows too, where an absolute path is "D:\...": Node's
// import() reads that as a URL with the scheme "d:" and refuses it (v2.0.5's
// first Windows build). Build scripts import files by file:// URL.
test("build scripts import files by file:// URL, never by a bare path", async () => {
  const fs = await import("node:fs/promises");
  const dir = new URL("../../app/scripts/", import.meta.url);
  for (const name of await fs.readdir(dir)) {
    if (!/\.(mjs|js|cjs)$/.test(name)) continue;
    const text = await fs.readFile(new URL(name, dir), "utf8");
    for (const m of text.matchAll(/await import\(([^)]*\))?[^)]*)\)/g)) {
      const arg = m[1];
      if (/^["'`]/.test(arg)) continue; // a package or a relative specifier
      assert.match(arg, /pathToFileURL\(|new URL\(/, `${name}: import(${arg}) needs a file:// URL`);
    }
  }
});
