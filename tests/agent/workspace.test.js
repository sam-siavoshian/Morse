// The agent's file reach ends at its workspace, symbolic links included.
import { tempDir } from "../helpers/home.js";
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { mkdirSync, writeFileSync, symlinkSync } from "node:fs";
import { inWorkspace } from "../../src/agent/bridge.js";
import { fileHandlers } from "../../src/agent/runners/loop.js";

test("inWorkspace refuses paths that leave the workspace, by .. or through a link", { skip: process.platform === "win32" && "symlinks need extra rights on Windows" }, async () => {
  const ws = path.join(tempDir("morse-ws-"), "ws");
  const outside = tempDir("morse-outside-");
  mkdirSync(path.join(ws, "feat"), { recursive: true });
  writeFileSync(path.join(outside, "secret.txt"), "private");
  writeFileSync(path.join(outside, "feature.json"), "{}");
  symlinkSync(outside, path.join(ws, "out"));
  symlinkSync(path.join(outside, "secret.txt"), path.join(ws, "feat", "s.txt"));
  symlinkSync(path.join(outside, "not-yet.txt"), path.join(ws, "feat", "dangling.txt"));

  assert.equal(inWorkspace(ws, "feat/a.js"), path.join(ws, "feat", "a.js"));
  assert.equal(inWorkspace(ws, "new/deeper/b.js"), path.join(ws, "new", "deeper", "b.js"));
  for (const bad of ["../x", "/etc/passwd", "out", "out/feature.json", "out/new/file", "feat/s.txt", "feat/dangling.txt"]) {
    assert.throws(() => inWorkspace(ws, bad), /outside your workspace/, bad);
  }
  const files = fileHandlers(ws);
  await assert.rejects(files.workspace_read({ path: "out/secret.txt" }), /outside your workspace/);
  await assert.rejects(files.workspace_write({ path: "out/planted.txt", content: "x" }), /outside your workspace/);
});
