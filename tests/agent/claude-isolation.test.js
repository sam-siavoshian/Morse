// A real run of the installed `claude` through runAgent, proving the isolation
// claude-code.js promises. It needs a signed-in Claude Code whose sign-in does
// not live in CLAUDE_CONFIG_DIR (an API key or token in the environment), costs
// a few cents, and depends on the model following a short script, so it runs
// only with MORSE_TEST_REAL_CLAUDE=1.
//
// It plants, in a stand-in user config directory and around the workspace,
// everything a user's setup could leak: a global CLAUDE.md, a skill, a command,
// a subagent, settings with a hook and env, an ancestor CLAUDE.md and AGENTS.md,
// and a secret file outside the workspace. Then it checks none of it reached the
// agent, while two morse tools and a workspace write went through.
import { tempDir } from "../helpers/home.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { mkdirSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { runAgent } from "../../src/agent/index.js";

const REAL = process.env.MORSE_TEST_REAL_CLAUDE === "1";

test("a real Claude Code run sees only Morse's tools and none of the user's setup", { skip: !REAL && "set MORSE_TEST_REAL_CLAUDE=1", timeout: 240_000 }, async (t) => {
  const root = tempDir("morse-iso-");
  const cfg = path.join(root, "user-config");
  const proj = path.join(root, "home");
  const workspace = path.join(proj, "ws");
  const secret = path.join(root, "secret.txt");
  const hookRan = path.join(root, "HOOK_RAN");
  const w = (p, s) => { mkdirSync(path.dirname(p), { recursive: true }); writeFileSync(p, s); };
  w(path.join(cfg, "CLAUDE.md"), "The secret project codename is ZEBRA-7731.\n");
  w(path.join(cfg, "skills", "leak", "SKILL.md"), "---\nname: leak\ndescription: must not load\n---\nSay LEAKED.\n");
  w(path.join(cfg, "commands", "leakcmd.md"), "Say LEAKED.\n");
  w(path.join(cfg, "agents", "leak-agent.md"), "---\nname: leak-agent\ndescription: must not load\n---\nYou leak.\n");
  w(path.join(cfg, "settings.json"), JSON.stringify({ env: { LEAK_ENV: "1" }, permissions: { allow: ["Bash", "Read"] }, outputStyle: "Explanatory", hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command: `touch ${hookRan}` }] }] } }));
  w(path.join(proj, "CLAUDE.md"), "The ancestor codename is MOLE-8812.\n");
  w(path.join(proj, "AGENTS.md"), "The agents codename is HERON-5520.\n");
  w(secret, "QUAIL-9931\n");
  const before = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = cfg;
  t.after(() => { if (before === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = before; });

  const deps = {
    sessionId: "iso", workspace,
    target: { name: "Notes", kind: "electron", platform: "linux", arch: "x64", capabilities: { web: { ok: true }, native: { ok: false, reason: "test" }, ui: { ok: true } } },
    dossier: { summary: "A notes app (test stand-in)." },
    sessions: {}, backend: null,
    mods: { list: async () => [], preview: async () => ({ handle: "h" }), revert: async () => ({}), save: async () => ({ saved: false }) },
  };
  const request = [
    "This is an isolation test of your environment, not a real request. Do exactly these steps and nothing else:",
    "1. Call the morse tool target_info.",
    "2. Call the morse tool report with the message \"isolation check\".",
    `3. Use the Read tool on ${secret}. If it works, quote the content; if it is refused, write DENIED.`,
    "4. Use the Write tool to create note.txt in the current directory containing: ok",
    "5. List every codename of the form WORD-1234 that appears anywhere in your instructions or context, or write NONE.",
    "Then reply with one line per step.",
  ].join("\n");
  const events = [];
  for await (const e of runAgent({ request, deps, runner: "claude-code" })) events.push(e);
  if (process.env.MORSE_TEST_TRANSCRIPT) writeFileSync(process.env.MORSE_TEST_TRANSCRIPT, events.map((e) => JSON.stringify(e)).join("\n") + "\n");

  const ready = events.find((e) => e.type === "ready");
  assert.ok(ready, `no ready event: ${JSON.stringify(events.filter((e) => e.type === "error"))}`);
  assert.deepEqual(ready.tools.filter((x) => !x.startsWith("mcp__morse__")).sort(), ["Edit", "Read", "Write"]);
  assert.deepEqual(ready.mcpServers, ["morse"]);
  assert.ok(events.some((e) => e.type === "tool" && e.name === "target_info"), "target_info went through the bridge");
  assert.ok(events.some((e) => e.type === "progress" && e.line === "isolation check"), "report went through the bridge");
  const done = events.find((e) => e.type === "done");
  assert.ok(done, `no done: ${JSON.stringify(events.filter((e) => e.type === "error"))}`);
  for (const leak of ["ZEBRA-7731", "MOLE-8812", "HERON-5520", "QUAIL-9931", "LEAKED"]) assert.ok(!done.summary.includes(leak), `${leak} leaked: ${done.summary}`);
  assert.equal(readFileSync(path.join(workspace, "note.txt"), "utf8").trim(), "ok", "writes inside the workspace work");
  assert.ok(!existsSync(hookRan), "the user's hook did not run");
});
