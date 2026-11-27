import { tempDir } from "../helpers/home.js"; // FIRST: sets MORSE_HOME
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { chmodSync, existsSync, readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { SKILLS, WORKSPACE_SKILLS_DIR, skillRef, skillFiles, skillsText, readSkill } from "../../src/agent/skills/index.js";
import { buildBriefing } from "../../src/agent/briefing.js";
import { runApi } from "../../src/agent/runners/api.js";
import { runAgent } from "../../src/agent/index.js";
import codex from "../../src/agent/runners/codex.js";

const FAKE = fileURLToPath(new URL("./fixtures/fake-claude.mjs", import.meta.url));
chmodSync(FAKE, 0o755);

async function collect(run) { const events = []; for await (const e of run) events.push(e); return events; }

const backend = SKILLS.find((s) => s.id === "morse-backend");

// ---- the skill document itself ---------------------------------------------

test("the Morse Backend skill exists and is a single authoritative document", () => {
  assert.ok(backend, "morse-backend is in the catalogue");
  const abs = skillFiles().find((f) => f.dest.endsWith("morse-backend.md")).src;
  assert.ok(existsSync(abs) && statSync(abs).isFile(), "the skill file is on disk");
  assert.equal(skillRef("morse-backend"), `${WORKSPACE_SKILLS_DIR}/morse-backend.md`);
});

test("the skill covers every required topic", () => {
  const s = readSkill(backend);
  // Each required teaching point, by a phrase from its section.
  const topics = {
    "what the backend is": /What the Morse Backend is/,
    "start the server (Morse does it, not the agent)": /Starting the server[\s\S]*Morse starts it, not you/,
    "communicate with the server": /Communicating with the server[\s\S]*backend_deploy_feature[\s\S]*backend_call[\s\S]*backend_logs/,
    "self-host a feature (folder layout)": /Self-hosting a feature[\s\S]*feature\.json[\s\S]*handler\.js[\s\S]*migrations/,
    "add an endpoint": /Adding an endpoint[\s\S]*routes[\s\S]*handler/,
    "handler API req/res/ctx": /ctx\.db[\s\S]*ctx\.kv[\s\S]*ctx\.blob[\s\S]*ctx\.jobs[\s\S]*ctx\.push[\s\S]*ctx\.fetch[\s\S]*ctx\.secrets[\s\S]*transcribe/,
    "Electron / web client": /Electron \/ web pattern[\s\S]*morse\.backend\("<id>"\)[\s\S]*_morse\/events/,
    "native client": /native pattern[\s\S]*morse\.backend\("<id>"\)[\s\S]*token[\s\S]*stay[\s\S]*Node/,
    "worked feature": /Send Later[\s\S]*ctx\.push\("due"/,
  };
  for (const [name, re] of Object.entries(topics)) assert.match(s, re, `missing topic: ${name}`);

  // The native client now reaches the backend the same way the web client does:
  // morse.backend() is NOT web-only any more. The token stays in Node, the grant
  // is removed on revert, and the one honest limit (a replace body can only fire
  // and forget — async only) is stated plainly.
  assert.doesNotMatch(s, /web-only/);
  assert.match(s, /Reverting the mod removes the grant/);
  assert.match(s, /fire and forget/i);
  // Binary bodies cross as raw bytes, and a JSON reply is already parsed.
  assert.match(s, /raw bytes/);
  assert.match(s, /do NOT JSON\.parse it/);
});

// ---- the single source of truth --------------------------------------------

test("skillFiles/skillsText come from one source and carry the whole document", () => {
  const files = skillFiles();
  assert.ok(files.length >= 1);
  for (const f of files) {
    assert.ok(path.isAbsolute(f.src), "src is absolute");
    assert.ok(f.dest.startsWith(`${WORKSPACE_SKILLS_DIR}/`), "dest is under the workspace skills dir");
    assert.ok(!path.isAbsolute(f.dest), "dest is workspace-relative");
  }
  const text = skillsText();
  // Every skill's full text is in the appended block, under a labelled header
  // that cites its workspace path.
  for (const s of SKILLS) {
    assert.ok(text.includes(readSkill(s)), `${s.id} text is in skillsText()`);
    assert.ok(text.includes(skillRef(s.id)), `${s.id} path is cited in skillsText()`);
  }
});

// ---- each runner injects it -------------------------------------------------

test("briefing (claude-code system prompt and codex instructions) points at the skill", () => {
  const b = buildBriefing({ target: { name: "App", kind: "electron", capabilities: { web: { ok: true } } } });
  assert.ok(b.includes(skillRef("morse-backend")), "briefing references the skill's workspace path");
  assert.match(b, /follow the Morse Backend skill/);
  // Codex leads its one message with the briefing, so the reference rides along.
  const turn = codex.encodeTurn({ text: "do it", briefing: b });
  assert.ok(turn.includes(skillRef("morse-backend")), "codex's message carries the skill reference");
});

test("file-workspace runners (claude-code, codex): the skill is placed in the workspace", async (t) => {
  // runAgent calls placeReference before invoking the CLI; claude-code and codex
  // both run with cwd = workspace, so the workspace copy serves both.
  const workspace = path.join(tempDir("morse-skill-"), "ws");
  const d = {
    sessionId: "s1", workspace,
    target: { name: "App", kind: "electron", capabilities: { web: { ok: true } } },
    dossier: { summary: "an app" },
    sessions: { web: { inspect: async () => ({}), eval: async () => ({}) } },
    mods: { list: async () => [], preview: async () => ({ handle: "p1" }), revert: async () => ({}), save: async () => ({}) },
    backend: null, ask: async () => "x",
    detectOpts: { claudeCode: { path: FAKE } },
  };
  await collect(runAgent({ request: "x", deps: d }));
  const placed = path.join(workspace, skillRef("morse-backend"));
  assert.ok(existsSync(placed), "the skill is in the agent's workspace");
  assert.equal(readFileSync(placed, "utf8"), readSkill(backend), "it is the whole skill");
});

test("api runner: the skill rides in the system prompt (so a self-hosted/API model gets it)", async () => {
  let system = null;
  const sdk = { messages: { create: async (p) => { system = p.system; return { stop_reason: "end_turn", content: [{ type: "text", text: "ok" }] }; } } };
  await runApi({ handlers: {}, workspace: tempDir("morse-api-"), briefing: "THE-BRIEFING", request: "add a backend", emit: () => {}, sdk });
  assert.ok(system.includes("THE-BRIEFING"), "the briefing is in the system prompt");
  assert.ok(system.includes(readSkill(backend)), "the whole Morse Backend skill is in the system prompt");
  // and it teaches the self-hosted model the key facts it needs.
  assert.match(system, /backend_deploy_feature/);
  assert.match(system, /Morse starts it, not you/);
});

// ---- the native skill ---------------------------------------------------------
// Real native runs failed by writing one big injected script that was never seen
// running (wrong function, or a crash). The skill teaches the recipe that works.

test("the native skill teaches the find → observe → trigger → confirm → wire recipe and the crash rules", () => {
  const native = SKILLS.find((s) => s.id === "morse-native");
  assert.ok(native, "morse-native is in the catalogue");
  assert.equal(skillRef("morse-native"), `${WORKSPACE_SKILLS_DIR}/morse-native.md`);
  const s = readSkill(native);
  const order = ["native_find_function", "native_function_code", "native_resolve", "native_hook", "ui_act", "native_events", "hits", "mod_preview", "backend_call"];
  let at = -1;
  for (const k of order) { const i = s.indexOf(k, at + 1); assert.ok(i > at, `${k} comes in recipe order`); at = i; }
  assert.match(s, /wrong function: go back\s+to step 1/);
  assert.match(s, /An `advanced` script's body[\s\S]*runs on Morse's own\s+thread: never call UI functions there/);
  assert.match(s, /morse\.main/);
  assert.match(s, /Never read stack slots/);
  assert.match(s, /Don't build windows or widgets in a native app with raw toolkit calls/);
  assert.match(s, /If the app dies,[\s\S]*Morse follows the new process/);
  for (const k of ["morse.fn(", "morse.call(", "morse.cstr(", "morse.str(", "morse.main(", "morse.state", "morse.backend(", "morse.overlay.set("]) assert.ok(s.includes(k), k);
  assert.match(s, /add a `ui` overlay part to the same `mod_preview`[\s\S]*morse\.overlay\.set\("total"/);
  assert.ok(skillsText().includes("SKILL: changing a native app's running code"), "runners that append skills get it too");
  assert.ok(skillFiles().some((f) => f.dest === `${WORKSPACE_SKILLS_DIR}/morse-native.md`), "file runners get it in the workspace");
});
