// Stop through a whole run (runAgent, the model loop, the tools): what the person allowed isn't done any
// more once they stopped, and a command that is already running ends.
import { tempDir } from "../helpers/home.js"; // FIRST: sets MORSE_HOME
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { runAgent } from "../../src/agent/index.js";
import { scriptedModel, tool, reply, say } from "../service/fakes.js";

const ms = (n) => new Promise((r) => setTimeout(r, n));
async function until(fn, timeout) {
  for (const end = Date.now() + timeout; Date.now() < end; await ms(20)) if (fn()) return true;
  return false;
}

// One request that calls one tool. approve(stop) is the person at the card.
function start(call, approve) {
  const model = scriptedModel(({ step }) => (step === 0 ? reply(call) : say("Done.")));
  const run = runAgent({ request: "do it", deps: {
    sessionId: "s1", workspace: path.join(tempDir("morse-stop-run-"), "ws"), backupDir: tempDir("morse-stop-kept-"),
    target: { name: "Spotify", kind: "electron", capabilities: { web: { ok: true } } }, dossier: { summary: "an electron app" },
    sessions: {}, backend: null, mods: { list: async () => [] }, ask: async () => "",
    approveHost: async () => { approve(() => run.cancel()); return true; },
    fetch: model.fetch, openaiKey: "test-key", detectOpts: { openai: { apiKey: "test-key" } },
  } });
  const ended = (async () => { const events = []; for await (const e of run) events.push(e); return events; })();
  return { ended, model, stop: () => run.cancel() };
}

const WHEN = {
  "nobody stops: it is written": [() => {}, "after"],
  "Stop in the same moment as the yes: it stays as it was": [(stop) => stop(), "before"],
  "Stop just behind the yes, while Morse copies the file first: it stays as it was": [(stop) => setImmediate(stop), "before"],
};
for (const [what, [approve, content]] of Object.entries(WHEN)) {
  test(`a file the person said yes to, and ${what}`, async () => {
    const file = path.join(tempDir("morse-stop-file-"), "list.txt");
    writeFileSync(file, "before");
    const { ended, model } = start(tool("host_write", { path: file, content: "after" }), approve);
    const last = (await ended).at(-1);
    await ms(300); // a write that is still on its way
    assert.equal(readFileSync(file, "utf8"), content);
    assert.equal(last.reason, content === "before" ? "abort" : null);
    if (content === "before") assert.equal(model.calls.length, 1, "the model isn't asked again");
  });
}

test("Stop while a command runs: it is gone, and the rest of it never runs", { skip: process.platform === "win32" && "a shell command" }, async () => {
  const dir = tempDir("morse-stop-command-"), pidFile = path.join(dir, "pid"), late = path.join(dir, "late");
  const { ended, stop, model } = start(tool("host_run", { command: `echo $$ > '${pidFile}'\nsleep 4\necho late > '${late}'` }), () => {});
  const written = () => (existsSync(pidFile) ? Number(readFileSync(pidFile, "utf8")) : 0);
  assert.ok(await until(() => written() > 1, 8000), "the command runs");
  const pid = written(), alive = () => { try { process.kill(pid, 0); return true; } catch (e) { return e.code !== "ESRCH"; } };
  assert.ok(alive());
  stop();
  assert.ok(await until(() => !alive(), 2000), `the command (${pid}) still runs 2 s after the Stop`);
  assert.equal((await ended).at(-1).reason, "abort");
  await ms(4500);
  assert.ok(!existsSync(late), "the rest of the command ran");
  assert.equal(model.calls.length, 1);
});
