import { tempDir } from "../helpers/home.js"; // FIRST: sets MORSE_HOME
import { test } from "node:test";
import assert from "node:assert/strict";
import { SKILLS, skillRef, skillsText, readSkill } from "../../src/agent/skills/index.js";
import { buildBriefing } from "../../src/agent/briefing.js";
import { instructionsText } from "../../src/agent/instructions.js";
import { runOpenAI } from "../../src/agent/runners/openai.js";

const backend = SKILLS.find((s) => s.id === "morse-backend");

// ---- the skill document itself ---------------------------------------------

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
    "search by meaning": /ctx\.vectors\(name[\s\S]*searchText[\s\S]*ctx\.ai\.embed/,
    "undo a bad migration": /backs up[\s\S]*backend_backups action=restore/,
    "system notifications": /ctx\.notify\(title, body\)[\s\S]*"notify"[\s\S]*5 a minute/,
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

test("skillsText comes from one source and carries every whole document under its heading", () => {
  const text = skillsText();
  for (const s of SKILLS) {
    assert.ok(text.includes(readSkill(s)), `${s.id} text is in skillsText()`);
    assert.ok(text.includes(`===== SKILL: ${s.title} =====`), `${s.id} has its heading`);
    assert.ok(skillRef(s.id).includes(`SKILL: ${s.title}`), `the briefing's pointer names ${s.id}'s heading`);
  }
});

// ---- every runner gets it in the instructions --------------------------------

test("the briefing points at the skill, and the instructions carry it (the local runner and Morse's server)", () => {
  const b = buildBriefing({ target: { name: "App", kind: "electron", capabilities: { web: { ok: true } } } });
  assert.ok(b.includes(skillRef("morse-backend")), "the briefing points at the skill's section");
  assert.match(b, /follow the Morse Backend skill/);
  assert.doesNotMatch(b, /\.reference\/skills/, "no skill files in the workspace any more");
  const all = instructionsText({ target: { name: "App", kind: "electron" } });
  assert.ok(all.includes(readSkill(backend)), "the whole skill follows the briefing");
});

test("the local runner: the skill rides in the developer message", async () => {
  let first = null;
  const fetch = async (_u, init) => {
    first ??= JSON.parse(init.body).input[0];
    return new Response(JSON.stringify({ output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }], usage: {} }), { status: 200 });
  };
  await runOpenAI({ handlers: {}, workspace: tempDir("morse-skill-"), briefing: "THE-BRIEFING", request: "add a backend", emit: () => {}, fetch, apiKey: "k" });
  assert.equal(first.role, "developer");
  const text = first.content[0].text;
  assert.ok(text.includes("THE-BRIEFING"), "the briefing is in the instructions");
  assert.ok(text.includes(readSkill(backend)), "the whole Morse Backend skill is in the instructions");
  assert.match(text, /backend_deploy_feature/);
  assert.match(text, /Morse starts it, not you/);
});

// ---- the native skill ---------------------------------------------------------
// Real native runs failed by writing one big injected script that was never seen
// running (wrong function, or a crash). The skill teaches the recipe that works.

test("the native skill teaches the find → observe → trigger → confirm → wire recipe and the crash rules", () => {
  const native = SKILLS.find((s) => s.id === "morse-native");
  assert.ok(native, "morse-native is in the catalogue");
  assert.equal(skillRef("morse-native"), `the "SKILL: changing a native app's running code" section below`);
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
  assert.match(s, /native_inspect what=widgets/, "it says how to find where a view goes");
  assert.match(s, /GTK 3[\s\S]*AppKit \(Mac\)[\s\S]*Win32 controls \(Windows\)/, "views on every desktop system");
  assert.match(s, /`id:102`/, "a Windows anchor by control id");
  assert.match(s, /kind:"view", anchor:/, "UI inside the app's window comes first");
  assert.ok(s.indexOf('kind:"view"') < s.indexOf("add a `ui` overlay part"), "the overlay is the fallback");
  assert.ok(skillsText().includes("SKILL: changing a native app's running code"), "every runner gets it in the instructions");
});
