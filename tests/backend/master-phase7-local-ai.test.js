import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { promises as fs } from "node:fs";
import { validateManifest } from "../../backend/src/manifest.js";
import { DaemonManager, listCachedModels, callLocalAi } from "../../backend/src/daemons.js";

test("Phase 7: manifest validates daemon & local_ai capabilities and enforces loopback healthUrl", () => {
  const ok = validateManifest({
    id: "local-llm",
    routes: [{ method: "POST", path: "/ask" }],
    permissions: { capabilities: ["daemon", "local_ai"] },
    daemons: [{
      name: "llama",
      command: "llama-server",
      args: ["--port", "8080"],
      healthUrl: "http://127.0.0.1:8080/health",
      idleTimeoutMs: 60_000,
    }],
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.manifest.daemons.length, 1);
  assert.equal(ok.manifest.daemons[0].name, "llama");

  // Rejects non-loopback healthUrl
  const badUrl = validateManifest({
    id: "bad-daemon",
    routes: [{ method: "GET", path: "/x" }],
    permissions: { capabilities: ["daemon"] },
    daemons: [{ name: "d1", command: "node", healthUrl: "https://evil.example.com/health" }],
  });
  assert.equal(badUrl.ok, false);
  assert.ok(badUrl.errors.some((e) => e.includes("loopback")));

  // Rejects daemons without "daemon" capability
  const noCap = validateManifest({
    id: "no-cap",
    routes: [{ method: "GET", path: "/x" }],
    daemons: [{ name: "d1", command: "node" }],
  });
  assert.equal(noCap.ok, false);
});

test("Phase 7: DaemonManager spawns, reuses, health-checks, and stops managed local compute daemons", async () => {
  const mgr = new DaemonManager();
  try {
    const spec = {
      name: "echo-worker",
      command: "node",
      program: process.execPath, // the registry finds an allowed command on PATH and passes its path
      args: ["-e", "setInterval(() => {}, 1000)"],
      idleTimeoutMs: 60_000,
    };
    const first = await mgr.ensure("feat-ai", spec);
    assert.equal(first.running, true);
    assert.equal(first.reused, false);
    assert.ok(first.pid > 0);

    const second = await mgr.ensure("feat-ai", spec);
    assert.equal(second.reused, true);
    assert.equal(second.pid, first.pid);

    assert.equal(mgr.status("feat-ai", "echo-worker").running, true);
    assert.equal(mgr.stopOne("feat-ai", "echo-worker"), true);
    assert.equal(mgr.status("feat-ai", "echo-worker").running, false);
  } finally {
    mgr.stopAll();
  }
});

test("Phase 7: listCachedModels and callLocalAi work against ~/.morse/models and loopback OpenAI-compatible server", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "morse-models-"));
  await fs.writeFile(path.join(tmp, "qwen2.5-7b.gguf"), "fake-weights");

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      id: "chatcmpl-local",
      model: body.model,
      choices: [{ message: { role: "assistant", content: `local:${body.messages[0].content}` } }],
    }));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;

  try {
    const cache = await listCachedModels({ MORSE_MODELS_DIR: tmp });
    assert.equal(cache.dir, tmp);
    assert.equal(cache.models.length, 1);
    assert.equal(cache.models[0].name, "qwen2.5-7b.gguf");

    // The local AI server the person set (MORSE_LOCAL_AI_URL).
    const reply = await callLocalAi("chat", {
      model: "qwen2.5-7b",
      prompt: "hello",
    }, { env: { MORSE_LOCAL_AI_URL: `http://127.0.0.1:${port}/v1` } });
    assert.equal(reply.choices[0].message.content, "local:hello");

    await assert.rejects(
      () => callLocalAi("chat", { endpoint: "https://api.openai.com/v1", prompt: "nope" }),
      /loopback/,
    );
  } finally {
    server.close();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
