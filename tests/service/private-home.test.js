// ~/.morse is private: the daemon makes it 0700, its key and token files
// 0600, and everything it creates afterwards follows (umask 077).
import { tempDir } from "../helpers/home.js";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync, statSync, existsSync, chmodSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FAKE_DAEMON = path.join(HERE, "fixtures", "fake-daemon.js");
const mode = (p) => statSync(p).mode & 0o777;

test("the daemon makes ~/.morse private, tightens old key files, and creates new files 0600", { skip: process.platform === "win32" && "POSIX modes only" }, async (t) => {
  const home = path.join(tempDir("morse-priv-"), "home");
  mkdirSync(path.join(home, "backend"), { recursive: true, mode: 0o755 });
  chmodSync(home, 0o755);
  for (const f of ["settings.json", "credits.json", "backend/token", "backend/manager.json"]) { writeFileSync(path.join(home, f), "{}"); chmodSync(path.join(home, f), 0o644); }
  const child = spawn(process.execPath, [FAKE_DAEMON], { env: { ...process.env, MORSE_HOME: home }, stdio: "ignore" });
  t.after(() => child.kill("SIGKILL"));
  const sock = path.join(home, "service.sock");
  for (let i = 0; i < 100 && !existsSync(sock); i++) await new Promise((r) => setTimeout(r, 100));
  assert.ok(existsSync(sock), "the daemon came up");
  assert.equal(mode(home), 0o700);
  assert.equal(mode(path.join(home, "backend")), 0o700);
  for (const f of ["settings.json", "credits.json", "backend/token", "backend/manager.json"]) assert.equal(mode(path.join(home, f)), 0o600, f);
  assert.equal(mode(path.join(home, "logs")), 0o700);
  assert.equal(mode(path.join(home, "logs", "service.log")), 0o600);
  assert.equal(mode(sock) & 0o077, 0, "no one else can open the socket");
});

test("lockDownHome sets umask 077 so later files are private", { skip: process.platform === "win32" && "POSIX modes only" }, async () => {
  const dir = tempDir("morse-umask-");
  const script = `import { lockDownHome } from ${JSON.stringify(path.join(HERE, "..", "..", "src", "shared", "private.js"))};
import { writeFileSync, mkdirSync, statSync } from "node:fs";
process.umask(0o022);
await lockDownHome({ home: ${JSON.stringify(path.join(dir, "h"))} });
writeFileSync(${JSON.stringify(path.join(dir, "h", "f"))}, "x"); mkdirSync(${JSON.stringify(path.join(dir, "h", "d"))});
console.log((statSync(${JSON.stringify(path.join(dir, "h", "f"))}).mode & 0o777).toString(8), (statSync(${JSON.stringify(path.join(dir, "h", "d"))}).mode & 0o777).toString(8));`;
  const out = await new Promise((resolve) => { const c = spawn(process.execPath, ["--input-type=module", "-e", script]); let o = ""; c.stdout.on("data", (d) => (o += d)); c.stderr.on("data", (d) => (o += d)); c.on("close", () => resolve(o.trim())); });
  assert.equal(out, "600 700");
});
