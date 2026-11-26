// The bundled lyrics example, end to end, with a fake transcriber. It proves
// the product flow: the client posts audio it captured from the user's own
// playback, the feature transcribes it into timestamped lines, caches them by
// track id, and serves them back. It must transcribe ONLY the bytes posted to
// it — its manifest declares no outbound hosts, so it cannot fetch audio from
// anywhere.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { startServer, EXAMPLES } from "./helpers.js";
import { fakeTranscriber } from "../../backend/src/transcribe.js";

let S;
before(async () => {
  S = await startServer({ transcribeCfg: { provider: "fake", fake: fakeTranscriber(["Morse adds synced lyrics", "to a song that has none"]) } });
  const out = await (await S.call("/features/lyrics", { method: "PUT", body: JSON.stringify(await bundleDir(path.join(EXAMPLES, "lyrics"))) })).json();
  assert.equal(out.ok, true, JSON.stringify(out));
});
after(async () => { await S.app.close(); });

test("lyrics: transcribe posted audio into synced lines, cache by track id", async () => {
  const audio = Buffer.from("pretend these are captured PCM samples");
  const post = await S.call("/f/lyrics/transcribe?track=track-7", { method: "POST", headers: { "content-type": "audio/wav" }, body: audio });
  const rec = await post.json();
  assert.equal(post.status, 200);
  assert.equal(rec.trackId, "track-7");
  assert.equal(rec.provider, "fake");
  assert.equal(rec.lines.length, 2);
  assert.equal(rec.lines[0].text, "Morse adds synced lyrics");
  assert.ok(typeof rec.lines[0].start === "number" && typeof rec.lines[0].end === "number");

  const got = await (await S.call("/f/lyrics/lyrics/track-7")).json();
  assert.equal(got.trackId, "track-7");
  assert.deepEqual(got.lines, rec.lines, "served from cache");
});

test("lyrics: unknown track is 404; empty audio and missing track are 400", async () => {
  assert.equal((await S.call("/f/lyrics/lyrics/does-not-exist")).status, 404);
  assert.equal((await S.call("/f/lyrics/transcribe?track=x", { method: "POST", body: Buffer.alloc(0) })).status, 400);
  assert.equal((await S.call("/f/lyrics/transcribe", { method: "POST", body: Buffer.from("x") })).status, 400);
});

test("lyrics: DELETE forgets a track", async () => {
  await S.call("/f/lyrics/transcribe?track=track-9", { method: "POST", body: Buffer.from("abc") });
  assert.equal((await S.call("/f/lyrics/lyrics/track-9")).status, 200);
  assert.equal((await (await S.call("/f/lyrics/lyrics/track-9", { method: "DELETE" })).json()).ok, true);
  assert.equal((await S.call("/f/lyrics/lyrics/track-9")).status, 404);
});

test("lyrics declares no outbound hosts, so it cannot reach a streaming service", async () => {
  const manifest = JSON.parse((await bundleDir(path.join(EXAMPLES, "lyrics"))).files["feature.json"]);
  assert.deepEqual(manifest.permissions.hosts, []);
});

// Read a feature dir into a deploy bundle (same shape the manager builds).
import { promises as fs } from "node:fs";
async function bundleDir(dir) {
  const files = {};
  for (const name of await fs.readdir(dir)) files[name] = await fs.readFile(path.join(dir, name), "utf8");
  return { files };
}
