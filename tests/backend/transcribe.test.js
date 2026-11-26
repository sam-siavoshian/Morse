// The transcribe capability's interface: the OpenAI-compatible path against a
// fake server (multipart upload, verbose_json → segments + words), provider
// selection and auto-fallback, and the fake provider. No real network.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { transcribe, transcribeOpenAI, transcribeStatus, fakeTranscriber, detectWhisper } from "../../backend/src/transcribe.js";

let server, base, calls, respond;
before(async () => {
  calls = []; respond = null;
  server = http.createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    const form = await new Response(Buffer.concat(chunks), { headers: { "content-type": req.headers["content-type"] || "" } }).formData();
    calls.push({ url: req.url, auth: req.headers.authorization, model: form.get("model"), format: form.get("response_format"), gran: form.getAll("timestamp_granularities[]"), name: form.get("file")?.name });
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

test("OpenAI: multipart upload asks for verbose_json with segment+word granularity", async () => {
  const out = await transcribeOpenAI(Buffer.from("AUDIO"), { mime: "audio/wav" }, { baseUrl: base, apiKey: "sk-x", model: "whisper-1" });
  assert.equal(calls[0].url, "/v1/audio/transcriptions");
  assert.equal(calls[0].auth, "Bearer sk-x");
  assert.equal(calls[0].model, "whisper-1");
  assert.equal(calls[0].format, "verbose_json");
  assert.deepEqual(calls[0].gran, ["segment", "word"]);
  assert.equal(out.provider, "openai");
  assert.equal(out.text, "hello world");
  assert.equal(out.language, "english");
  assert.equal(out.segments.length, 1);
  assert.equal(out.segments[0].text, "hello world");
  assert.equal(out.segments[0].words.length, 2, "words attached to the covering segment");
  assert.equal(out.segments[0].words[0].word, "hello");
});

test("OpenAI: a rejected key is reported", async () => {
  respond = (res) => res.writeHead(401).end("{}");
  try { await assert.rejects(transcribeOpenAI(Buffer.from("a"), {}, { baseUrl: base, apiKey: "bad" }), /key was rejected/); }
  finally { respond = null; }
});

test("provider selection: auto prefers openai, falls back on outage", async () => {
  const cfg = { provider: "auto", openai: { baseUrl: base, apiKey: "sk-x" } };
  assert.equal((await transcribe(Buffer.from("a"), {}, cfg)).provider, "openai");
  respond = (res) => res.writeHead(503).end("{}");
  try {
    // no local whisper here, so auto has nothing to fall back to → clear error
    await assert.rejects(transcribe(Buffer.from("a"), {}, cfg), /no provider|whisper|configured/);
  } finally { respond = null; }
});

test("fake provider yields deterministic timestamped segments", async () => {
  const out = await transcribe(Buffer.from("abc"), {}, { provider: "fake", fake: fakeTranscriber(["one", "two", "three"]) });
  assert.equal(out.provider, "fake");
  assert.equal(out.segments.length, 3);
  assert.ok(out.segments[0].end > out.segments[0].start);
});

test("status describes what is available", async () => {
  const st = await transcribeStatus({ provider: "auto", openai: { apiKey: "sk-x", baseUrl: base } }, { PATH: "" });
  assert.equal(st.available, true);
  assert.deepEqual(st.providers, ["openai"]);
  const none = await transcribeStatus({ provider: "auto" }, { PATH: "" });
  assert.equal(none.available, false);
  assert.match(none.hint, /OpenAI|whisper/);
});

test("detectWhisper returns null when no binary is on PATH (never auto-downloads)", async () => {
  assert.equal(await detectWhisper({ PATH: "/nonexistent-dir-xyz" }), null);
});
