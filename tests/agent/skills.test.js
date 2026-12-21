import { tempDir } from "../helpers/home.js"; // FIRST: sets MORSE_HOME
import { test } from "node:test";
import assert from "node:assert/strict";
import { SKILLS, skillRef, skillsText, readSkill } from "../../src/agent/skills/index.js";
import { buildBriefing } from "../../src/agent/briefing.js";
import { instructionsText } from "../../src/agent/instructions.js";
import { runOpenAI } from "../../src/agent/runners/openai.js";
import { TOOL_NAMES } from "../../src/agent/tools.js";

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

// ---- how a request is engineered ---------------------------------------------

test("the engineering skill comes first and teaches the method, the layers and the rule", () => {
  assert.equal(SKILLS[0].id, "morse-engineering", "read before the others");
  const s = readSkill(SKILLS[0]);
  const topics = {
    "the question": /If I were an engineer on this app's team, with its source in front of me,\s+>\s+how would I build this into the app\?/,
    "understand the request": /## 1\. Understand the request/,
    "engineering steps, with a worked list": /## 2\. Turn it into engineering steps[\s\S]*Get the song's sound[\s\S]*transcription model[\s\S]*component that draws lyrics/,
    "a look is built in every layer, with a switch of Morse's own": /Find every surface the app draws and what draws each one[\s\S]*backdrop-filter[\s\S]*a row your part adds to its\s+settings screen/,
    "the request is about what it names, never something smaller": /Name what the request is about, and keep to it[\s\S]*It is not about the website that is open in the tab[\s\S]*never build a smaller, easier request in\s+place of the one you were given/,
    "list the app's own surfaces first": /List the app's own surfaces before you change one[\s\S]*`web_pages` shows the pages open now, not all the app has[\s\S]*chrome:\/\/\*[\s\S]*What no page holds[\s\S]*drawn by the program's own code[\s\S]*try it properly before you say it can't\s+be done/,
    "what the app already has is where you start, never the answer": /What the app already has is where you start, never the answer[\s\S]*Control-click and choose Translate is\s+not an answer[\s\S]*Never end a request\s+for a feature or a change with steps for the person to do themselves[\s\S]*build what it lacks/,
    "translation, worked as engineering steps": /For translation in a chat app:[\s\S]*Read each message as the app shows it[\s\S]*a Morse Backend feature[\s\S]*Draw the translation under its bubble[\s\S]*Add the row to the app's settings/,
    "a feature stays; it is not done once by hand in the chat": /A feature is something that stays, not something you do once[\s\S]*Never answer a request for a feature by offering to do its\s+job by hand in this conversation[\s\S]*by asking the person to demonstrate or choose first[\s\S]*Build the thing that does it/,
    "a feature in Morse itself, worked as engineering steps": /For a feature in Morse itself that watches how the person uses their apps[\s\S]*a Backend job that asks the\s+computer every so often \(`host_exec`[\s\S]*a `self` panel in the Morse window[\s\S]*pause, resume, and clear what it has kept/,
    "a settings step is not an engineering step": /"open the app's settings and choose…", "tell the person to\s+right-click and pick…", or "ask the person to show me…", it is not an\s+engineering step/,
    "the architecture: what draws it, its data, its state": /## 3\. Learn the architecture[\s\S]*What draws it[\s\S]*Where its data comes from[\s\S]*Where its state lives/,
    "self-painted surfaces are found in the code": /paints itself[\s\S]*native_find_function/,
    "every layer the person can see": /covers every layer the\s+person can see, not only the one that is easiest to reach/,
    "each layer's tool": /## 4\. Implement each step[\s\S]*a `web` part[\s\S]*a `native` part[\s\S]*a Morse Backend feature/,
    "the rule": /## 5\. Build it; never configure it[\s\S]*never how a request is\s+delivered/,
    "reading and adding stay open": /Reading is fine[\s\S]*Adding to it is the point/,
    "no extensions": /No extensions, ever\.\*\* Not installed from a store, not written by you and\s+loaded/,
  };
  for (const [name, re] of Object.entries(topics)) assert.match(s, re, `missing topic: ${name}`);
  assert.ok(skillsText().indexOf("===== SKILL: engineering it") < skillsText().indexOf("===== SKILL: building it the real way"));
  // Every tool it names is a real one.
  for (const t of ["web_pages", "web_inspect", "web_theme", "native_inspect", "ui_tree", "native_find_function", "native_function_code", "web_endpoints", "web_modules", "dossier", "target_info", "mod_preview", "ui_act"]) {
    assert.ok(s.includes("`" + t + "`"), `names ${t}`);
    assert.ok(TOOL_NAMES.includes(t), `${t} is a tool`);
  }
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
