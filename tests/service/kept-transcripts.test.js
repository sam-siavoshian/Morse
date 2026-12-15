// A failed run keeps its transcript (keys wiped, 0600, the last 5), so why it
// failed can be read after its session is gone.
import { tempDir } from "../helpers/home.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs, statSync, readFileSync } from "node:fs";
import path from "node:path";
import { keepTranscript } from "../../src/service/sessions.js";
import { vault } from "../../src/keys/index.js";

test("a failed run's transcript is kept with every saved key wiped, 0600, the last 5 only", async () => {
  const KEY = "sk-proj-KEPTTRANSCRIPT-0123456789";
  await vault().set("openai_api_key", KEY);
  const dir = tempDir("kept-");
  const work = tempDir("work-");
  const file = path.join(work, "s1.agent.json");
  await fs.writeFile(file, JSON.stringify({ strands: 1, messages: [{ role: "user", content: [{ text: `use ${KEY} and ${Buffer.from(KEY).toString("base64")}` }] }] }));
  const out = await keepTranscript(file, "s1", { dir });
  const text = readFileSync(out, "utf8");
  assert.ok(!text.includes(KEY) && !text.includes(Buffer.from(KEY).toString("base64")), "no key, in any form");
  assert.match(text, /‹key›/);
  if (process.platform !== "win32") assert.equal(statSync(out).mode & 0o077, 0);
  for (let i = 0; i < 7; i++) await keepTranscript(file, `s${i + 2}`, { dir });
  assert.equal((await fs.readdir(dir)).length, 5, "only the last five");
  assert.equal(await keepTranscript(path.join(work, "missing.json"), "x", { dir }), null, "nothing to keep, nothing written");
});
