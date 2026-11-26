import "../helpers/home.js"; // FIRST: sets MORSE_HOME before paths.js reads it
import { test } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { promises as fs } from "node:fs";
import { runCli } from "../../src/agent/runners/cli.js";
import claudeCode from "../../src/agent/runners/claude-code.js";
import codex from "../../src/agent/runners/codex.js";
import apiRunner, { runApi } from "../../src/agent/runners/api.js";
import { detectAgents, runAgent } from "../../src/agent/index.js";

const tmp = () => fs.mkdtemp(path.join(os.tmpdir(), "morse-agent-"));

// Collect events from an async iterable until `pred` is satisfied or it ends.
async function collectUntil(iter, pred, timeoutMs = 4000) {
  const events = [];
  const deadline = Date.now() + timeoutMs;
  for await (const e of iter) {
    events.push(e);
    if (pred(e, events)) return events;
    if (Date.now() > deadline) break;
  }
  return events;
}

// ---- detection ----

test("detectAgents reports codex as absent on this box and api by env", () => {
  const agents = detectAgents({ api: { apiKey: "" } });
  assert.equal(agents.codex.installed, false);
  assert.equal(agents.api.signedIn, false);
  const withKey = apiRunner.detect({ apiKey: "sk-x" });
  assert.equal(withKey.signedIn, true);
});

test("claude-code command uses current, verified flags (no --system-prompt-file)", () => {
  const { args, briefingMode } = claudeCode.command({ path: "claude", briefing: "BRIEF", mcpConfigPath: "/tmp/m.json", model: "opus" });
  const s = args.join(" ");
  assert.match(s, /--append-system-prompt BRIEF/);
  assert.ok(!s.includes("--system-prompt-file"), "this CLI version has no --system-prompt-file");
  assert.match(s, /--strict-mcp-config/);
  assert.match(s, /--mcp-config \/tmp\/m\.json/);
  assert.match(s, /--tools Read Write Edit/);
  assert.match(s, /--permission-prompts none/);
  assert.match(s, /--model opus/);
  assert.equal(briefingMode, "append");
});

test("codex command injects rea+morse as -c overrides and rides the briefing in-band", () => {
  const { args, briefingMode, streamInput } = codex.command({
    path: "codex", mcpConfigPath: "/x", workspace: "/ws",
    reaServer: { command: "rea", args: ["mcp"] },
    morseServer: { command: "node", args: ["mcp-server.js"], env: { MORSE_BRIDGE_TOKEN: "t" } },
  });
  const s = args.join(" ");
  assert.match(s, /mcp_servers\.rea\.command="rea"/);
  assert.match(s, /mcp_servers\.morse\.command="node"/);
  assert.match(s, /--sandbox workspace-write/);
  assert.equal(briefingMode, "firstMessage");
  assert.equal(streamInput, false);
  const turn = codex.encodeTurn({ text: "do it", briefing: "BRIEF", first: true });
  assert.match(turn, /<instructions>\nBRIEF/);
});

// ---- CLI driver against a fake binary ----

// A fake `claude`: reads one stdin line, then emits a scripted stream-json
// conversation (init, text delta, an assistant tool_use, a success result).
const FAKE_CLAUDE = `#!/usr/bin/env node
let input="";process.stdin.on("data",d=>input+=d);
process.stdin.once("data",()=>{
  const out=o=>process.stdout.write(JSON.stringify(o)+"\\n");
  out({type:"system",subtype:"init",model:"claude-fable-5-2",tools:["Read"],mcp_servers:[{name:"morse"},{name:"rea"}]});
  out({type:"stream_event",event:{type:"content_block_delta",delta:{type:"text_delta",text:"Looking at the app"}}});
  out({type:"assistant",message:{content:[{type:"tool_use",id:"tu1",name:"web_inspect",input:{selector:"body"}}]}});
  out({type:"result",subtype:"success",is_error:false,result:"done"});
});
`;

test("the CLI driver turns stream-json into ready/progress/tool/done events", async (t) => {
  const dir = await tmp();
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const bin = path.join(dir, "fake-claude.mjs");
  await fs.writeFile(bin, FAKE_CLAUDE, { mode: 0o755 });

  const events = [];
  const driver = runCli(
    { bin: process.execPath, args: [bin], env: process.env, encodeTurn: claudeCode.encodeTurn, parseLine: claudeCode.parseLine },
    { emit: (e) => events.push(e), cwd: dir, idleMs: 3000 },
  );
  driver.writeTurn({ text: "make it big", first: true });
  driver.endInput();
  await driver.done;

  const types = events.map((e) => e.type);
  assert.ok(types.includes("ready"));
  assert.ok(events.some((e) => e.type === "tool" && e.name === "web_inspect"));
  assert.ok(events.some((e) => e.type === "progress" && /Looking/.test(e.text)));
  assert.ok(types.includes("done"));
});

test("cancelling the driver kills the process and reverts unsaved previews", async (t) => {
  const dir = await tmp();
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  // A fake that never exits on its own.
  const bin = path.join(dir, "hang.mjs");
  await fs.writeFile(bin, `process.stdin.resume();setInterval(()=>{},1000);`, { mode: 0o755 });
  let reverted = false;
  const driver = runCli(
    { bin: process.execPath, args: [bin], env: process.env, encodeTurn: (t) => JSON.stringify(t) + "\n", parseLine: () => {} },
    { emit: () => {}, cwd: dir, idleMs: 60000, revertUnsaved: async () => { reverted = true; } },
  );
  driver.writeTurn({ text: "x", first: true });
  await new Promise((r) => setTimeout(r, 100));
  driver.cancel();
  await driver.done;
  assert.equal(reverted, true);
});

// ---- API runner tool loop with a fake SDK ----

function fakeSdk(script) {
  let i = 0;
  return { messages: { create: async () => script[i++] } };
}
function fakeHandlers(record) {
  return {
    web_inspect: async (a) => { record.push(["web_inspect", a]); return { ok: true }; },
    report: async (a) => { record.push(["report", a]); return { ok: true }; },
  };
}

test("api runner loops tool_use → tool_result → final text", async () => {
  const record = [];
  const events = [];
  const sdk = fakeSdk([
    { content: [{ type: "tool_use", id: "t1", name: "web_inspect", input: { selector: "x" } }], stop_reason: "tool_use" },
    { content: [{ type: "text", text: "All set." }], stop_reason: "end_turn" },
  ]);
  const api = runApi({ handlers: fakeHandlers(record), emit: (e) => events.push(e), request: "change it", briefing: "B", sdk, apiKey: "sk" });
  await api.done;
  assert.deepEqual(record[0][0], "web_inspect");
  assert.ok(events.some((e) => e.type === "tool" && e.name === "web_inspect"));
  const done = events.find((e) => e.type === "done");
  assert.match(done.turn, /All set/);
});

// ---- runAgent integration (API path: no subprocess) ----

function integrationDeps(sdkScript, extra = {}) {
  const emitted = [];
  const reverts = [];
  const deps = {
    sessionId: "sess-test",
    target: { name: "Obsidian", kind: "electron", capabilities: { web: { ok: true } } },
    dossier: { summary: "obsidian notes app" },
    sessions: { web: { inspect: async () => ({}), eval: async () => ({}) } },
    mods: {
      preview: async (parts) => ({ handle: "p1", parts }),
      revert: async (h) => { reverts.push(h); return { reverted: h }; },
      save: async (m) => ({ id: "mod_1", title: m.title }),
      list: async () => [],
    },
    backend: null,
    reaMcpConfig: () => ({ command: "rea", args: ["mcp"] }),
    detectOpts: { api: { apiKey: "sk-x" } },
    sdk: undefined,
    ...extra,
  };
  // Inject the fake SDK via deps by monkeypatching runApi path: runAgent reads
  // deps.sdk? No — pass through a wrapper below.
  return { deps, emitted, reverts };
}

test("runAgent (api) emits preview, tracks it, and reverts on cancel", async () => {
  const { deps, reverts } = integrationDeps();
  const sdk = fakeSdk([
    { content: [{ type: "tool_use", id: "t1", name: "mod_preview", input: { parts: [{ kind: "web", css: "b{}" }] } }], stop_reason: "tool_use" },
    { content: [{ type: "tool_use", id: "t2", name: "ask_user", input: { question: "keep it?" } }], stop_reason: "tool_use" },
  ]);
  const session = await runAgent({ request: "bold text", deps: { ...deps, sdk }, runner: "api" });
  assert.equal(session.runner, "api");
  const events = await collectUntil(session, (e) => e.type === "question");
  assert.ok(events.some((e) => e.type === "preview" && e.handle === "p1"), "preview tracked + emitted");
  await session.cancel();
  assert.deepEqual(reverts, ["p1"], "cancel reverts the unsaved preview");
});

test("runAgent (api) answers an ask_user question and finishes", async () => {
  const { deps } = integrationDeps();
  const sdk = {
    messages: {
      create: async ({ messages }) => {
        const answered = messages.some((m) => Array.isArray(m.content) && m.content.some((b) => b.type === "tool_result"));
        if (answered) return { content: [{ type: "text", text: "Saved your choice." }], stop_reason: "end_turn" };
        return { content: [{ type: "tool_use", id: "q1", name: "ask_user", input: { question: "left or right?" } }], stop_reason: "tool_use" };
      },
    },
  };
  const session = await runAgent({ request: "pick a side", deps: { ...deps, sdk }, runner: "api" });
  const collected = [];
  (async () => { for await (const e of session) collected.push(e); })();
  await new Promise((r) => setTimeout(r, 30));
  const q = collected.find((e) => e.type === "question");
  assert.ok(q, "a question was emitted");
  session.answer("left", q.id);
  await new Promise((r) => setTimeout(r, 60));
  assert.ok(collected.some((e) => e.type === "done" && /Saved your choice/.test(e.turn)));
});
