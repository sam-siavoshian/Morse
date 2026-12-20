// The Lambda package: the server's code plus exactly the app modules it uses,
// at the same relative paths, and it runs from the packed folder.
import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { build } from "../scripts/build.js";

test("build: the server and the briefing, skills, tools and prices; nothing that touches the person's computer", async (t) => {
  const out = mkdtempSync(path.join(os.tmpdir(), "morse-build-"));
  t.after(() => rmSync(out, { recursive: true, force: true }));
  const files = await build(out);
  for (const f of ["cloud/src/lambda.js", "cloud/src/handler.js", "cloud/src/store/dynamo.js", "src/agent/briefing.js", "src/agent/instructions.js",
    "src/agent/tools.js", "src/agent/models.js", "src/agent/ideas.js", "src/agent/skills/index.js", "src/agent/skills/morse-backend.md", "src/agent/skills/morse-program.md"]) {
    assert.ok(files.includes(f), f);
  }
  // No runners, adapters, bridge or file handlers: the tools run on the person's computer.
  assert.ok(!files.some((f) => /runners|adapters|bridge|service\/|cloud\/src\/local\.js/.test(f)), files.join("\n"));
  assert.equal(JSON.parse(readFileSync(path.join(out, "package.json"), "utf8")).type, "module");

  // The packed handler builds the same instructions as the source tree.
  const packed = await import(pathToFileURL(path.join(out, "src/agent/instructions.js")).href);
  const source = await import("../../src/agent/instructions.js");
  const ctx = { target: { name: "Notes", kind: "electron" }, dossier: { summary: "x" }, mods: [] };
  assert.equal(packed.instructionsText(ctx), source.instructionsText(ctx));
  const lambda = await import(pathToFileURL(path.join(out, "cloud/src/lambda.js")).href);
  assert.equal(typeof lambda.handler, "function");
});
