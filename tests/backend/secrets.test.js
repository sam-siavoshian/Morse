// Secrets a person typed in a feature's permission prompt reach the Morse
// Backend: kept 0600 by the manager, handed to the server in its environment,
// read by name.
import { home } from "../helpers/home.js";
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { promises as fs } from "node:fs";
import { loadConfig } from "../../backend/src/config.js";
import { setSecrets } from "../../src/backend/index.js";

test("the server reads typed secrets by name, beside MORSE_SECRET_ ones", () => {
  const cfg = loadConfig({ MORSE_HOME: home, MORSE_SECRET_OLD_KEY: "a", MORSE_SECRETS_JSON: JSON.stringify({ "weather.key": "b", empty: "" }) });
  assert.deepEqual(cfg.secrets, { old_key: "a", "weather.key": "b" });
  assert.deepEqual(loadConfig({ MORSE_HOME: home, MORSE_SECRETS_JSON: "not json" }).secrets, {});
});

test("setSecrets keeps them in ~/.morse/backend/secrets.json, 0600, merged and checked", async () => {
  assert.deepEqual(await setSecrets({ weather_key: "k1", "bad name!": "x", long: "y".repeat(9000) }), { changed: true });
  assert.deepEqual(await setSecrets({ weather_key: "k1" }), { changed: false }, "the same value changes nothing");
  await setSecrets({ OTHER: "k2" });
  const file = path.join(home, "backend", "secrets.json");
  assert.deepEqual(JSON.parse(await fs.readFile(file, "utf8")), { weather_key: "k1", other: "k2" });
  if (process.platform !== "win32") assert.equal((await fs.stat(file)).mode & 0o077, 0);
});
