// When the app's process is gone — the person closed it, or a native change
// crashed it — the session follows the reopened app (the same executable, a new
// process) instead of failing every later tool call with "process N is not
// running", and says plainly when there is nothing to follow yet. Seen for real
// in demo/e2e-native: after a crash the agent asked the person to reopen the
// calculator, they did, and the session still pointed at the dead process.
import { tempDir } from "../helpers/home.js";
import test from "node:test";
import assert from "node:assert/strict";
import { createSessionManager } from "../../src/service/sessions.js";
import { createAttachments } from "../../src/service/attach.js";
import { fakeComposition, fakeTarget } from "./fakes.js";

function setup() {
  const app = fakeTarget({ name: "Calc", id: "exe:calc", pid: 700, exe: "/usr/bin/calc", kind: "native" });
  const comp = fakeComposition({ targets: [app] });
  const running = new Set([700]);
  comp.targets.alive = (pid) => running.has(pid);
  const notes = [], events = [];
  const sessions = createSessionManager({
    comp, settings: { resolved: async () => ({ agent: "auto" }) }, workRoot: tempDir("morse-work-"),
    attachments: createAttachments({ comp }), emit: (_id, e) => events.push(e), notify: (m, p) => notes.push([m, p]),
  });
  return { app, comp, running, sessions, notes, events };
}

test("a session whose app exited follows the reopened app on the next adapter use", async () => {
  const { app, comp, running, sessions, notes, events } = setup();
  const { sessionId } = await sessions.open({ pid: 700 });
  const s = sessions.get(sessionId);
  const first = await s.adapter("native");
  assert.equal(first.target.pid, 700);

  // The app dies; nothing has reopened it yet.
  running.delete(700);
  await assert.rejects(s.adapter("native"), /Calc is not running any more \(process 700 exited\)\. Ask the person to open it again \(ask_user\)[\s\S]*Morse follows the new process/);
  const info = await s.agentDeps("x").currentTarget();
  assert.equal(info.running, false);
  assert.match(info.note, /not running any more/);

  // The person reopens it: a new process of the same executable.
  comp.targets._list[0] = { ...app, pid: 900, pids: [900] };
  running.add(900);
  const next = await s.adapter("native");
  assert.equal(next.target.pid, 900, "attached to the new process");
  assert.notEqual(next, first, "not the adapter of the dead process");
  assert.equal(s.target.pid, 900);
  assert.deepEqual(notes.at(-1), ["target.changed", { sessionId, target: s.target }]);
  assert.ok(events.some((e) => e.type === "progress" && /Following the reopened Calc/.test(e.line)));
  assert.equal((await s.agentDeps("x").currentTarget()).pid, 900);
  await sessions.closeAll();
});

test("a reopened app on another desktop session is not followed", async () => {
  const { app, comp, running, sessions } = setup();
  const { sessionId } = await sessions.open({ pid: 700 });
  const s = sessions.get(sessionId);
  running.delete(700);
  comp.targets._list[0] = { ...app, pid: 950, pids: [950] };
  running.add(950);
  comp.targets.sameSession = (pid) => pid !== 950;
  await assert.rejects(s.adapter("native"), /not running any more/);
  assert.equal(s.target.pid, 700);
  await sessions.closeAll();
});

test("an app that is still running is left alone; without a liveness check nothing changes", async () => {
  const { comp, sessions } = setup();
  const { sessionId } = await sessions.open({ pid: 700 });
  const s = sessions.get(sessionId);
  assert.equal(await s.followApp(), false);
  delete comp.targets.alive;
  assert.equal(s.appAlive(), true);
  assert.equal((await s.adapter("native")).target.pid, 700);
  await sessions.closeAll();
});

// Seen for real in Cursor: Morse reopened the app after its change was on it, the change went
// with the old process, and the bar went on saying "Try it" about nothing.
test("the app reopened under a live change: the overlay is told the change went with it", async () => {
  const { app, comp, running, sessions, events } = setup();
  const { sessionId } = await sessions.open({ pid: 700 });
  const s = sessions.get(sessionId);
  await s.applyPreview([{ kind: "web", css: "a{}" }], { request: "a change", gen: s.gen });
  assert.ok(events.some((e) => e.type === "preview"));
  running.delete(700);
  comp.targets._list[0] = { ...app, pid: 900, pids: [900] };
  running.add(900);
  await s.adapter("native");
  assert.equal(s.preview, null);
  assert.equal(events.filter((e) => e.type === "preview.gone").length, 1);
  assert.ok(!s.view().events.some((e) => e.type === "preview"), "drawn again, it isn't there either");
  await sessions.closeAll();
});
