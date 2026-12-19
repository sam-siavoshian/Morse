// The service socket's key handshake: a client must prove it can read the
// key file (only this user can), and the service must prove it too, so a
// pipe another account made first gets nothing from Morse's clients.
import { tempDir } from "../helpers/home.js";
import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import path from "node:path";
import { statSync, existsSync, writeFileSync } from "node:fs";
import { listen, endpoint, keyPathFor, connectAuthed } from "../../src/service/transport.js";
import { createClient } from "../../src/service/client.js";
import { createService } from "../../src/service/service.js";
import { fakeComposition } from "./fakes.js";
import { VERSION } from "../../src/service/version.js";

const sockIn = () => path.join(tempDir("morse-auth-"), "s.sock");

test("a connection without the key gets no answer and is dropped", async (t) => {
  const sock = sockIn();
  const svc = await createService({ composition: fakeComposition({}), socketPath: sock, watchInterval: 1e9 });
  await svc.start();
  t.after(() => svc.stop());
  if (process.platform !== "win32") assert.equal(statSync(keyPathFor(sock)).mode & 0o777, 0o600);

  const raw = net.connect(endpoint(sock));
  let got = "";
  raw.on("data", (d) => (got += d));
  raw.on("error", () => {});
  await new Promise((r) => raw.once("connect", r));
  const closed = new Promise((r) => raw.once("close", r));
  raw.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "status" }) + "\n");
  await closed;
  assert.doesNotMatch(got, /"result"|"version"/, "no method ran");
  assert.match(got, /"morse":"hello"/);

  // A wrong key is refused the same way.
  const wrong = path.join(tempDir("morse-auth-"), "k");
  writeFileSync(wrong, "0".repeat(64));
  await assert.rejects(connectAuthed(sock, { keyPath: wrong }));

  // The real client still works.
  const client = createClient({ socketPath: sock });
  t.after(() => client.close());
  assert.equal((await client.call("status")).version, VERSION);
});

test("a client sends nothing to a server that can't prove it holds the key", async (t) => {
  const sock = sockIn();
  // A stand-in for a pipe another account created first: it says hello like
  // Morse, and records everything it is sent.
  let heard = "";
  const fake = net.createServer((s) => {
    s.on("data", (d) => { heard += d; s.write(JSON.stringify({ morse: "ok", proof: "f".repeat(64) }) + "\n"); });
    s.write(JSON.stringify({ morse: "hello", nonce: "a".repeat(32) }) + "\n");
  });
  await new Promise((r) => fake.listen(endpoint(sock), r));
  t.after(() => fake.close());
  writeFileSync(keyPathFor(sock), "1".repeat(64), { mode: 0o600 });
  const client = createClient({ socketPath: sock });
  await assert.rejects(client.call("session.request", { sessionId: "s", text: "my private request" }), /Something other than the Morse service/);
  assert.doesNotMatch(heard, /my private request|session\.request/);
});

test("the key file goes away when the service stops", async () => {
  const sock = sockIn();
  const l = await listen(sock, () => {});
  assert.ok(existsSync(keyPathFor(sock)));
  await l.close();
  assert.ok(!existsSync(keyPathFor(sock)));
});
