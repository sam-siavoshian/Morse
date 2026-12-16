// What target_info tells Morse's model a feature can do on this computer:
// transcribe (from the Morse Backend's providers) and the app's own sound
// (appAudio, when the target offers it), so it builds the real route instead
// of settling for a lookup. Through the real runner and tool handlers.

import { test } from "node:test";
import assert from "node:assert/strict";
import { startTestService, collect } from "./helper.js";
import { fakeComposition, fakeTarget, tool, say } from "./fakes.js";
import { REFERENCE_EXAMPLES } from "../../src/agent/index.js";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

async function targetInfoSeen({ appAudio, backendHealth }) {
  const spotify = fakeTarget();
  if (appAudio) spotify.capabilities.app_audio = appAudio;
  const composition = fakeComposition({
    targets: [spotify],
    script: ({ step }) => (step === 0 ? { status: "completed", output: [{ type: "reasoning", id: "rs_t0", summary: [] }, tool("target_info")], usage: { input_tokens: 0, output_tokens: 0 } } : say("Done.")),
  });
  if (backendHealth) composition.backend.status = async () => ({ running: true, mode: "node", health: backendHealth });
  const ctx = await startTestService({ composition });
  try {
    const opened = await ctx.client.call("session.open", {});
    const c = collect(ctx.client, opened.sessionId);
    await ctx.client.call("session.request", { sessionId: opened.sessionId, text: "add lyrics to songs that don't have them" });
    await c.waitFor("done");
    const res = composition.agent.sdk.calls.flatMap((x) => x.results).find((r) => /forFeatures/.test(r.text));
    assert.ok(res, "the model got target_info's answer");
    const json = JSON.parse(res.text.replace(/^<<app-data:[^\n]*\n/, "").replace(/\n<<end app-data>>$/, ""));
    return json;
  } finally { await ctx.stop(); }
}

test("target_info: with the Morse Backend up and the app's sound offered, the model learns both", async () => {
  const t = await targetInfoSeen({
    appAudio: { ok: true },
    backendHealth: { transcribe: { setting: "auto", available: true, providers: ["local"], hint: null } },
  });
  assert.deepEqual(t.forFeatures.transcribe, { available: true, providers: ["local"] });
  assert.deepEqual(t.forFeatures.appAudio, { available: true });
  assert.ok(Array.isArray(t.savedKeys), "the names of saved keys ride along");
});

test("target_info: unknown is said as unknown; an app without its sound offered says so", async () => {
  const t = await targetInfoSeen({});
  assert.equal(t.forFeatures.transcribe.available, null);
  assert.match(t.forFeatures.transcribe.note, /unknown until the Morse Backend runs/);
  assert.equal(t.forFeatures.appAudio.available, false);
  const off = await targetInfoSeen({ appAudio: { ok: false, reason: "macOS 14.2 or newer is needed" }, backendHealth: { transcribe: { available: false, providers: [], hint: "Set MORSE_OPENAI_API_KEY" } } });
  assert.deepEqual(off.forFeatures.appAudio, { available: false, note: "macOS 14.2 or newer is needed" });
  assert.deepEqual(off.forFeatures.transcribe, { available: false, providers: [], note: "Set MORSE_OPENAI_API_KEY" });
});

test("the agent's .reference carries the lyrics example beside send-later", () => {
  assert.deepEqual(REFERENCE_EXAMPLES, ["send-later", "lyrics"]);
  const examples = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "backend", "examples");
  for (const ex of REFERENCE_EXAMPLES) assert.ok(existsSync(path.join(examples, ex, "feature.json")), `${ex} exists to copy`);
});
