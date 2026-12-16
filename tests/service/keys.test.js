// The saved-keys vault (src/keys): encrypted at rest under a master key the
// system keychain keeps, values never listed, never lost to a passing failure.

import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs, statSync, existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { tempDir } from "../helpers/home.js";
import { createVault, hintFor, VaultError } from "../../src/keys/vault.js";
import { createKeychain, run } from "../../src/keys/keychain.js";
import { PROVIDERS, providerByName, keyLabel } from "../../src/keys/providers.js";

const KEY = "sk-proj-abcdefghijklmnopqrstuvwxyz0123456789";

// A stand-in for /usr/bin/security: an in-memory login keychain.
function fakeMacKeychain() {
  const items = new Map();
  const calls = [];
  let locked = false;
  const runner = async (cmd, args, { input = "" } = {}) => {
    calls.push({ cmd, args, input });
    if (cmd !== "/usr/bin/security") return { code: -1, stdout: "", stderr: "not found" };
    if (args[0] === "default-keychain") return { code: 0, stdout: "login.keychain-db", stderr: "" };
    if (locked) return { code: 51, stdout: "", stderr: "User interaction is not allowed." };
    if (args[0] === "find-generic-password") {
      const acct = args[args.indexOf("-a") + 1];
      return items.has(acct) ? { code: 0, stdout: `${items.get(acct)}\n`, stderr: "" } : { code: 44, stdout: "", stderr: "The specified item could not be found in the keychain." };
    }
    if (args[0] === "-i") {
      const m = /add-generic-password -U -s "Morse keys" -a (\S+) -w ([0-9a-f]+)/.exec(input);
      if (!m) return { code: 1, stdout: "", stderr: "bad command" };
      items.set(m[1], m[2]);
      return { code: 0, stdout: "", stderr: "" };
    }
    return { code: 1, stdout: "", stderr: "?" };
  };
  return { runner, items, calls, lock: (v = true) => { locked = v; } };
}

test("keys are encrypted at rest under a key the keychain keeps; the file shows no value", async () => {
  const home = tempDir("keys-");
  const kc = fakeMacKeychain();
  const v = createVault({ home, platform: "darwin", run: kc.runner });
  assert.equal(await v.protection(), null, "nothing saved yet");
  assert.deepEqual(await v.set("openai_api_key", `  ${KEY}\n`), { name: "openai_api_key", created: true });
  const raw = readFileSync(v.file, "utf8");
  assert.ok(!raw.includes(KEY) && !raw.includes("sk-proj"), "no value in the file");
  assert.equal(JSON.parse(raw).store, "keychain");
  assert.equal(statSync(v.file).mode & 0o077, 0, "only this account can read it");
  assert.equal(kc.items.size, 1, "one master key in the keychain");
  // The master key went in on stdin, never on a command line.
  for (const c of kc.calls) assert.ok(!c.args.some((a) => /^[0-9a-f]{64}$/.test(a)), JSON.stringify(c.args));
  assert.equal(await v.protection(), "keychain");

  // A fresh open (a restart) reads it back through the keychain.
  const again = createVault({ home, platform: "darwin", run: kc.runner });
  assert.equal(await again.get("openai_api_key"), KEY, "trimmed and kept");
  const list = await again.list();
  assert.deepEqual(list.map((k) => [k.name, k.provider, k.label, k.hint]), [["openai_api_key", "openai", "OpenAI key", "…6789"]]);
  assert.ok(!JSON.stringify(list).includes(KEY), "list never carries a value");
});

test("a locked keychain is an error, never a new key: saved keys are not lost", async () => {
  const home = tempDir("keys-");
  const kc = fakeMacKeychain();
  await createVault({ home, platform: "darwin", run: kc.runner }).set("anthropic_api_key", KEY);
  const before = readFileSync(path.join(home, "keys.vault"), "utf8");
  kc.lock();
  const v = createVault({ home, platform: "darwin", run: kc.runner });
  await assert.rejects(v.list(), (e) => e instanceof VaultError && e.code === "locked");
  await assert.rejects(v.set("other", "x".repeat(20)), (e) => e.code === "locked");
  assert.equal(readFileSync(path.join(home, "keys.vault"), "utf8"), before, "the vault is untouched");
  assert.equal(kc.items.size, 1, "no second master key");
  kc.lock(false);
  assert.equal(await createVault({ home, platform: "darwin", run: kc.runner }).get("anthropic_api_key"), KEY);
});

test("a vault opened with the wrong key, or changed on disk, refuses instead of reading garbage", async () => {
  const home = tempDir("keys-");
  const kc = fakeMacKeychain();
  await createVault({ home, platform: "darwin", run: kc.runner }).set("groq_api_key", KEY);
  const file = path.join(home, "keys.vault");
  const box = JSON.parse(readFileSync(file, "utf8"));
  const bytes = Buffer.from(box.data, "base64"); bytes[0] ^= 1;
  await fs.writeFile(file, JSON.stringify({ ...box, data: bytes.toString("base64") }));
  await assert.rejects(createVault({ home, platform: "darwin", run: kc.runner }).list(), (e) => e.code === "locked");
  await fs.writeFile(file, "{not json");
  await assert.rejects(createVault({ home, platform: "darwin", run: kc.runner }).list(), (e) => e.code === "damaged");
});

test("names and values are checked; replace keeps when it was added; remove takes it away", async () => {
  let t = 1000;
  const v = createVault({ home: tempDir("keys-"), platform: "none", now: () => t });
  for (const bad of ["", "has space", "../x", "a".repeat(129), "UPPER?"]) await assert.rejects(v.set(bad, KEY), (e) => e.code === "invalid", bad);
  await assert.rejects(v.set("x", "   "), /Paste the key first/);
  await assert.rejects(v.set("x", "k".repeat(8193)), /too long/);
  await v.set("My.Service_key", KEY, { provider: "nope" });
  assert.deepEqual((await v.list())[0], { name: "my.service_key", provider: null, label: "my.service_key", hint: "…6789", addedAt: 1000, updatedAt: 1000 });
  t = 2000;
  assert.equal((await v.set("my.service_key", `${KEY}X`)).created, false);
  const k = (await v.list())[0];
  assert.equal(k.addedAt, 1000); assert.equal(k.updatedAt, 2000); assert.equal(k.hint, "…789X");
  assert.deepEqual(await v.remove("my.service_key"), { removed: true });
  assert.deepEqual(await v.remove("my.service_key"), { removed: false });
  assert.deepEqual(await v.names(), []);
  assert.equal(await v.get("my.service_key"), null);
  assert.equal(hintFor("short"), "…", "a short value shows nothing of itself");
});

test("two saves at once both land", async () => {
  const v = createVault({ home: tempDir("keys-"), platform: "none" });
  await Promise.all(Array.from({ length: 12 }, (_, i) => v.set(`key_${i}`, `${KEY}${i}`)));
  assert.equal((await v.names()).length, 12);
  const fresh = createVault({ home: path.dirname(v.file), platform: "none" });
  assert.equal((await fresh.names()).length, 12, "and all of them are on disk");
});

test("the plain-text secrets.json of earlier versions moves into the vault and is removed", async () => {
  const home = tempDir("keys-");
  await fs.mkdir(path.join(home, "backend"), { recursive: true });
  const legacy = path.join(home, "backend", "secrets.json");
  await fs.writeFile(legacy, JSON.stringify({ OPENAI_API_KEY: KEY, slack_token: "xoxb-1234567890", "bad name": "x", empty: "" }));
  const v = createVault({ home, platform: "none" });
  assert.deepEqual(await v.names(), ["openai_api_key", "slack_token"]);
  assert.equal(existsSync(legacy), false, "the plain-text file is gone");
  assert.ok(!readFileSync(v.file, "utf8").includes("xoxb"));
  assert.equal((await v.list()).find((k) => k.name === "openai_api_key").provider, "openai");
});

test("without a keychain the master key is a file only this account can read", async () => {
  const home = tempDir("keys-");
  const v = createVault({ home, platform: "linux", env: {} }); // no D-Bus session: no keyring
  await v.set("deepgram_api_key", KEY);
  assert.equal(await v.protection(), "file");
  assert.equal(statSync(path.join(home, "keys.key")).mode & 0o077, 0);
  assert.ok(!readFileSync(path.join(home, "keys.key"), "utf8").includes(KEY));
});

test("the provider list: every name is a valid key name, labels read plainly", () => {
  for (const p of PROVIDERS) assert.match(p.name, /^[a-z0-9_.-]{1,128}$/, p.id);
  assert.equal(new Set(PROVIDERS.map((p) => p.name)).size, PROVIDERS.length);
  assert.equal(providerByName("openai_api_key").label, "OpenAI");
  assert.equal(keyLabel("openai_api_key"), "OpenAI key");
  assert.equal(keyLabel("slack_token"), "slack_token");
});

test("macOS for real: the master key goes in and comes back out of the login Keychain", { skip: process.platform !== "darwin" || !!process.env.CI }, async (t) => {
  const home = tempDir("keys-real-");
  const kc = createKeychain({ home });
  if (!(await kc.available())) return t.skip("no login keychain here");
  const v = createVault({ home });
  await v.set("openai_api_key", KEY);
  assert.equal(await v.protection(), "keychain");
  assert.equal(await createVault({ home }).get("openai_api_key"), KEY);
  // Clean up the test's keychain item.
  const acct = `morse-${(await import("node:crypto")).createHash("sha256").update(path.resolve(home)).digest("hex").slice(0, 16)}`;
  const del = await run("/usr/bin/security", ["delete-generic-password", "-s", "Morse keys", "-a", acct]);
  assert.equal(del.code, 0, del.stderr);
});
