// The person's saved keys reach the Morse Backend only through the vault
// (src/keys) and PUT /keys: never the environment, never a plain-text file.
import { home } from "../helpers/home.js";
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { promises as fs, existsSync, readFileSync } from "node:fs";
import { loadConfig } from "../../backend/src/config.js";
import { setSecrets } from "../../src/backend/index.js";
import { vault } from "../../src/keys/index.js";

test("the server reads MORSE_SECRET_ variables (development) and nothing of the person's keys from its environment", () => {
  const cfg = loadConfig({ MORSE_HOME: home, MORSE_SECRET_OLD_KEY: "a", MORSE_SECRETS_JSON: JSON.stringify({ "weather.key": "b" }) });
  assert.deepEqual(cfg.secrets, { old_key: "a" }, "the old shared pool variable is ignored");
});

test("setSecrets saves typed keys in the encrypted vault: no plain-text file, the same value changes nothing", async () => {
  assert.deepEqual(await setSecrets({ weather_key: "k1-0123456789", "bad name!": "x", empty: "  " }).catch((e) => ({ err: e.message })), { err: "A key's name can only use letters, digits, . _ and -." });
  assert.deepEqual(await vault().names(), [], "one bad name saves none of them");
  assert.deepEqual(await setSecrets({ weather_key: "k1-0123456789" }), { changed: true });
  assert.deepEqual(await setSecrets({ weather_key: "k1-0123456789" }), { changed: false });
  await setSecrets({ OTHER: "k2-0123456789" });
  assert.deepEqual(await vault().names(), ["other", "weather_key"]);
  assert.equal(existsSync(path.join(home, "backend", "secrets.json")), false);
  const raw = readFileSync(path.join(home, "keys.vault"), "utf8");
  assert.ok(!raw.includes("k1-0123456789") && !raw.includes("k2-0123456789"));
  if (process.platform !== "win32") assert.equal((await fs.stat(path.join(home, "keys.vault"))).mode & 0o077, 0);
});

test("keys are wiped from text as written and in the forms code turns them into", async () => {
  const { variants, makeRedactor } = await import("../../backend/src/redact.js");
  const KEY = "sk-proj-ABC123def456/+=";
  const wipe = makeRedactor([KEY, "short"]);
  const b = Buffer.from(KEY);
  for (const form of [KEY, b.toString("base64"), b.toString("base64").replace(/=+$/, ""), b.toString("base64url"), b.toString("hex"), b.toString("hex").toUpperCase(), encodeURIComponent(KEY), [...KEY].reverse().join("")]) {
    assert.equal(wipe(`before ${form} after`), "before ‹key› after", form);
  }
  assert.equal(wipe("a short word stays"), "a short word stays", "values under 8 characters wipe nothing");
  assert.deepEqual(variants("tiny"), []);
});
