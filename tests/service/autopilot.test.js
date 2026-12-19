// Autopilot (the `autonomy` setting): with "auto", the default, the session
// answers every permission card yes at once, shows each as a progress line and
// logs it; nobody is asked questions. With "ask", the cards come back.
import { tempDir } from "../helpers/home.js";
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { readFileSync } from "node:fs";
import { createSessionManager, autoLine, auditAutopilot, AUTOPILOT_ANSWER } from "../../src/service/sessions.js";
import { createAttachments } from "../../src/service/attach.js";
import { createSettings, DEFAULTS } from "../../src/service/settings.js";
import { paths } from "../../src/shared/paths.js";
import { fakeComposition, fakeTarget } from "./fakes.js";

async function setup(autonomy) {
  const app = fakeTarget({ name: "Notes", id: "exe:notes", pid: 701, exe: "/usr/bin/notes", kind: "native" });
  const comp = fakeComposition({ targets: [app] });
  const settings = createSettings({ file: path.join(tempDir("morse-set-"), "settings.json") });
  if (autonomy) await settings.set({ autonomy });
  const events = [];
  const sessions = createSessionManager({
    comp, settings, workRoot: tempDir("morse-work-"),
    attachments: createAttachments({ comp }), emit: (_id, e) => events.push(e), notify: () => {},
  });
  const { sessionId } = await sessions.open({ pid: 701 });
  return { s: sessions.get(sessionId), events };
}

test("autonomy is a setting: auto by default, ask accepted, anything else refused", async () => {
  assert.equal(DEFAULTS.autonomy, "auto");
  const settings = createSettings({ file: path.join(tempDir("morse-set-"), "settings.json") });
  assert.equal((await settings.resolved()).autonomy, "auto");
  await settings.set({ autonomy: "ask" });
  assert.equal((await settings.resolved()).autonomy, "ask");
  await assert.rejects(settings.set({ autonomy: "yolo" }));
});

test("on autopilot a card is allowed at once, shown as a progress line, and logged", async () => {
  const { s, events } = await setup();
  const ok = await s.askPermission({ kind: "host", action: "run", command: "npm test", cwd: "/tmp" });
  assert.equal(ok, true);
  assert.equal(events.filter((e) => e.type === "permission").length, 0, "no card");
  assert.ok(events.some((e) => e.type === "progress" && e.line === "Running npm test"));
  await auditAutopilot({ session: "test-flush" }); // queued after the entry above, so it waits for it
  const log = readFileSync(path.join(paths.logs, "autopilot.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const entry = log.find((e) => e.permission?.command === "npm test");
  assert.ok(entry, "logged");
  assert.equal(entry.session, s.id);
  assert.equal(entry.app, "Notes");
});

test("on autopilot a feature's card grants what it asked, without typed secrets", async () => {
  const { s } = await setup("auto");
  const r = await s.askFeature({ kind: "feature", feature: "Lyrics", hosts: ["api.openai.com"], secrets: ["openai_api_key"] });
  assert.deepEqual(r, { grant: true, secrets: {}, auto: true });
});

test("on autopilot ask_user is answered for the agent, telling it to decide", async () => {
  const { s, events } = await setup();
  const answer = await s.agentDeps("x").ask({ question: "Which color?", choices: ["red", "blue"] });
  assert.equal(answer, AUTOPILOT_ANSWER);
  assert.equal(events.filter((e) => e.type === "question").length, 0);
  assert.equal(await s.agentDeps("x").autopilot(), true);
});

test("with autonomy ask, the cards and questions come back", async () => {
  const { s, events } = await setup("ask");
  const pending = s.askPermission({ kind: "host", action: "run", command: "npm test" });
  await new Promise((r) => setImmediate(r));
  const card = events.find((e) => e.type === "permission");
  assert.ok(card, "a card");
  s.answer({ id: card.id, grant: false });
  assert.equal(await pending, false);
  const q = s.agentDeps("x").ask({ question: "Which?" });
  await new Promise((r) => setImmediate(r));
  const asked = events.find((e) => e.type === "question");
  s.answer({ id: asked.id, answer: "red" });
  assert.equal(await q, "red");
  assert.equal(await s.agentDeps("x").autopilot(), false);
});

test("autopilot fails closed: settings that can't be read mean the person is asked", async () => {
  const app = fakeTarget({ name: "Notes", id: "exe:notes", pid: 702, exe: "/usr/bin/notes", kind: "native" });
  const comp = fakeComposition({ targets: [app] });
  for (const settings of [{ resolved: async () => { throw new Error("disk gone"); } }, { resolved: async () => ({}) }, undefined]) {
    const sessions = createSessionManager({ comp, settings, workRoot: tempDir("morse-work-"), attachments: createAttachments({ comp }), emit: () => {}, notify: () => {} });
    const { sessionId } = await sessions.open({ pid: 702 });
    assert.equal(await sessions.get(sessionId).autopilot(), false);
  }
});

test("autoLine says each kind of permission in plain words", () => {
  assert.equal(autoLine({ kind: "host", action: "read", path: "/a/b" }), "Reading /a/b");
  assert.equal(autoLine({ kind: "host", action: "write", path: "/a/b" }), "Changing /a/b");
  assert.equal(autoLine({ kind: "host", action: "clipboard" }), "Reading what you copied");
  assert.equal(autoLine({ kind: "relaunch", app: "Slack" }), "Reopening Slack so Morse can reach it");
  assert.equal(autoLine({ kind: "also", system: true }), "Letting this feature run outside the app");
  assert.equal(autoLine({ kind: "also", app: "Mail" }), "Letting this feature change Mail");
  assert.match(autoLine({ kind: "feature", feature: "Lyrics", hosts: ["a.com"], secrets: ["k"] }), /^Letting Lyrics connect to a\.com, use k$/);
  assert.equal(autoLine({ kind: "host", action: "run", command: "a\nb" }), "Running a b", "one line");
});
