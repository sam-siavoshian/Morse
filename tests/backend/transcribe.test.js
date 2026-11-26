// The transcribe capability: the OpenAI-compatible request, every provider's
// output folded into one shape, provider selection, and a real run of the
// local-CLI path against a stand-in `whisper` executable. No real network.
import { tempDir } from "../helpers/home.js";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { promises as fs } from "node:fs";
import path from "node:path";
import { transcribe, transcribeOpenAI, transcribeStatus, detectWhisper, normalize, extFor } from "../../backend/src/transcribe.js";

let server, base, calls, respond;
before(async () => {
  calls = []; respond = null;
  server = http.createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    const form = await new Response(Buffer.concat(chunks), { headers: { "content-type": req.headers["content-type"] || "" } }).formData();
    const file = form.get("file");
    calls.push({ url: req.url, auth: req.headers.authorization, model: form.get("model"), format: form.get("response_format"), gran: form.getAll("timestamp_granularities[]"), name: file?.name, type: file?.type, bytes: file ? Buffer.from(await file.arrayBuffer()).toString() : null, language: form.get("language") });
    if (respond) return respond(res);
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
      text: "hello world", language: "english", duration: 1.5,
      segments: [{ start: 0, end: 1.5, text: " hello world" }],
      words: [{ word: "hello", start: 0, end: 0.6 }, { word: "world", start: 0.7, end: 1.5 }],
    }));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${server.address().port}/v1`;
});
after(() => server.close());
const noLocal = { PATH: "/nonexistent-morse-dir" };

test("OpenAI: the posted bytes go up as a named file, asking for segment and word timestamps", async () => {
  const out = await transcribeOpenAI(Buffer.from("AUDIO"), { mime: "audio/x-wav", language: "en" }, { baseUrl: base, apiKey: "sk-x", model: "whisper-1" });
  const c = calls.at(-1);
  assert.deepEqual([c.url, c.auth, c.model, c.format, c.name, c.type, c.bytes, c.language], ["/v1/audio/transcriptions", "Bearer sk-x", "whisper-1", "verbose_json", "audio.wav", "audio/x-wav", "AUDIO", "en"]);
  assert.deepEqual(c.gran, ["segment", "word"]);
  assert.equal(out.provider, "openai");
  assert.deepEqual(out.segments, [{ start: 0, end: 1.5, text: "hello world", words: [{ word: "hello", start: 0, end: 0.6 }, { word: "world", start: 0.7, end: 1.5 }] }]);
});

test("mime types map to extensions the API and ffmpeg accept", () => {
  assert.deepEqual(["audio/mpeg", "audio/x-m4a", "audio/webm;codecs=opus", "audio/wave", "application/octet-stream"].map(extFor), ["mp3", "m4a", "webm", "wav", "wav"]);
});

test("errors: a rejected key, an outage, and auto mode reports the real failure", async () => {
  respond = (res) => res.writeHead(401).end("{}");
  try { await assert.rejects(transcribeOpenAI(Buffer.from("a"), {}, { baseUrl: base, apiKey: "bad" }), /key was rejected/); }
  finally { respond = null; }
  respond = (res) => res.writeHead(503).end("overloaded");
  try { await assert.rejects(transcribe(Buffer.from("a"), {}, { provider: "auto", openai: { baseUrl: base, apiKey: "sk" } }, noLocal), /OpenAI returned 503: overloaded/); }
  finally { respond = null; }
  await assert.rejects(transcribe(Buffer.from("a"), {}, { provider: "openai", openai: {} }, noLocal), /no API key/);
  await assert.rejects(transcribe(Buffer.from("a"), {}, { provider: "off" }, noLocal), /turned off/);
  await assert.rejects(transcribe(Buffer.alloc(0), {}, { provider: "auto" }, noLocal), /empty audio/);
});

test("whisper.cpp -ojf output becomes segments with words, in seconds", () => {
  const out = normalize({ result: { language: "en" }, transcription: [
    { offsets: { from: 0, to: 2100 }, text: " Hello there", tokens: [{ text: "[_BEG_]", offsets: { from: 0, to: 0 } }, { text: " Hel", offsets: { from: 0, to: 400 } }, { text: "lo", offsets: { from: 400, to: 800 } }, { text: " there", offsets: { from: 900, to: 2100 } }] },
    { offsets: { from: 2100, to: 4000 }, text: " again", tokens: [{ text: " again", offsets: { from: 2100, to: 4000 } }] },
  ] }, "local");
  assert.deepEqual(out, { provider: "local", text: "Hello there again", language: "en", duration: 4, segments: [
    { start: 0, end: 2.1, text: "Hello there", words: [{ word: "Hello", start: 0, end: 0.8 }, { word: "there", start: 0.9, end: 2.1 }] },
    { start: 2.1, end: 4, text: "again", words: [{ word: "again", start: 2.1, end: 4 }] },
  ] });
});

test("local CLI: runs an installed openai-whisper-compatible binary on the posted audio", { skip: process.platform === "win32" && "the stand-in whisper is a #! script, which Windows can't run" }, async () => {
  const bin = tempDir("morse-whisper-");
  // A stand-in `whisper`: checks its arguments and writes <name>.json like the real CLI.
  await fs.writeFile(path.join(bin, "whisper"), `#!${process.execPath}
const fs = require("fs"), path = require("path");
const a = process.argv.slice(2), opt = (k) => a[a.indexOf(k) + 1];
if (opt("--output_format") !== "json" || opt("--word_timestamps") !== "True") process.exit(3);
const audio = fs.readFileSync(a[0], "utf8");
fs.writeFileSync(path.join(opt("--output_dir"), path.basename(a[0]).replace(/\\.[^.]+$/, ".json")), JSON.stringify({
  text: audio, language: opt("--language") || "xx",
  segments: [{ start: 0, end: 1.25, text: " " + audio, words: [{ word: " " + audio, start: 0.1, end: 1.2 }] }] }));
`, { mode: 0o755 });
  const env = { PATH: bin };
  assert.equal((await detectWhisper(env)).bin, path.join(bin, "whisper"));
  assert.deepEqual((await transcribeStatus({ provider: "local" }, env)).providers, ["local"]);
  const out = await transcribe(Buffer.from("la la la"), { mime: "audio/mpeg", language: "fr" }, { provider: "local" }, env);
  assert.deepEqual(out, { provider: "local", text: "la la la", language: "fr", segments: [{ start: 0, end: 1.25, text: "la la la", words: [{ word: "la la la", start: 0.1, end: 1.2 }] }] });
  // "auto" with no key uses it too.
  assert.equal((await transcribe(Buffer.from("x"), {}, { provider: "auto", openai: {} }, env)).provider, "local");
});

test("status explains what is available and never guesses a model download", async () => {
  assert.deepEqual((await transcribeStatus({ provider: "auto", openai: { apiKey: "sk", baseUrl: base } }, noLocal)).providers, ["openai"]);
  const none = await transcribeStatus({ provider: "auto" }, noLocal);
  assert.equal(none.available, false);
  assert.match(none.hint, /MORSE_OPENAI_API_KEY|whisper/);
  const cpp = await transcribeStatus({ provider: "local" }, { MORSE_WHISPER_BIN: "/opt/whisper-cli" });
  assert.equal(cpp.available, false);
  assert.match(cpp.hint, /needs a model/);
  assert.equal(await detectWhisper(noLocal), null);
});
