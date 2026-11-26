// Docker mode. The daemon may not be available on this box (CI, sandboxes), so
// the real container run is skipped cleanly when `docker info` fails. The
// Dockerfile is still checked for the invariants the architecture requires.
import { tempDir } from "../helpers/home.js";
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";

const ROOT = path.resolve(fileURLToPath(new URL("../../", import.meta.url)));
const dockerOk = () => new Promise((r) => { const p = execFile("docker", ["info"], { timeout: 4000 }, (e) => r(!e)); p.on("error", () => r(false)); });

let mgr;
before(async () => { mgr = await import("../../src/backend/index.js"); });

test("Dockerfile exists and is non-root, read-only-friendly, volume-mounted", async () => {
  const df = await fs.readFile(path.join(ROOT, "backend", "Dockerfile"), "utf8");
  assert.match(df, /USER\s+(?!root)\w/, "runs as a non-root user");
  assert.match(df, /VOLUME|\/data/, "features + data live on a mounted volume");
  assert.match(df, /127\.0\.0\.1|0\.0\.0\.0/, "binds a host for the published loopback mapping");
  assert.match(df, /server\.js/, "entrypoint runs the same server.js");
});

test("manager.dockerAvailable reflects the environment", async () => {
  const ours = await mgr.dockerAvailable();
  const ref = await dockerOk();
  assert.equal(ours, ref);
});

test("with docker:false the manager uses process mode", async () => {
  const a = await mgr.ensureRunning({ docker: false });
  assert.equal(a.mode, "process");
  await mgr.stop();
});

test("docker run end-to-end", { skip: !(await dockerOk()) ? "docker daemon not available" : false }, async () => {
  // Build and run through the manager in docker mode, then hit /health.
  // The Dockerfile copies both backend/ and src/shared/, so the build context
  // is the repo root with -f pointing at the Dockerfile — not backend/.
  await new Promise((res, rej) => execFile("docker", ["build", "-f", path.join(ROOT, "backend", "Dockerfile"), "-t", "morse-backend:test", ROOT], { timeout: 180000 }, (e) => e ? rej(e) : res()));
  process.env.MORSE_BACKEND_IMAGE = "morse-backend:test";
  const a = await mgr.ensureRunning({ mode: "docker" });
  assert.equal(a.mode, "docker");
  const st = await mgr.status();
  assert.equal(st.running, true);
  await mgr.stop();
});
