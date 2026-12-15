// The local socket under the service: a Unix domain socket on macOS and Linux,
// a named pipe on Windows.
//
// Single instance per user: a pid lock file is taken with O_EXCL before the
// socket is bound, so two daemons started at once cannot both win (the loser
// gets ALREADY_RUNNING). A lock or socket left by a daemon that died is
// recovered: the lock's pid is gone, or the socket does not answer.
//
// Only this user can connect: the socket's folder is 0700 when it is the Morse
// folder, and the socket itself is 0600. That holds on macOS and Linux, but a
// Windows named pipe lives in one machine-wide namespace: another account can
// try to open it, or create a pipe of the same name first and wait for Morse's
// clients. So every connection also proves, both ways, that it knows a key only
// this user can read (keyPathFor: a 0600 file the daemon writes as it starts):
//
//   server → {"morse":"hello","nonce":S}
//   client → {"morse":"auth","nonce":C,"proof":HMAC(key,"client|S|C")}
//   server → {"morse":"ok","proof":HMAC(key,"server|S|C")}      then JSON-RPC
//
// A client without the key is dropped before any method runs; a client never
// sends a request to a server that couldn't prove it holds the key.

import net from "node:net";
import { promises as fs } from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { windowsPipe, paths } from "../shared/paths.js";

const WIN = process.platform === "win32";

// What net listens on and connects to. On Windows a socket is a named pipe
// (\\.\pipe\…); a file path given there (a config, a test's temp folder)
// names the pipe for that path instead of failing, so the same socketPath
// works on every OS.
export function endpoint(socketPath, { win = WIN } = {}) {
  const p = String(socketPath);
  if (!win || /^\\\\[.?]\\pipe\\/i.test(p)) return p;
  return windowsPipe(p, "morse-sock");
}

// Where the connection key for socketPath lives: beside a socket file, or in
// the Morse folder for a named pipe.
export function keyPathFor(socketPath, { home = paths.home } = {}) {
  const p = String(socketPath);
  return /^\\\\[.?]\\pipe\\/i.test(p) ? path.join(home, "service.key") : `${p}.key`;
}

const HANDSHAKE_MS = 5000;
const mac = (key, side, s, c) => crypto.createHmac("sha256", key).update(`${side}|${s}|${c}`).digest("hex");
const same = (a, b) => typeof a === "string" && typeof b === "string" && a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

// Read one newline-terminated JSON line from sock; resolves { msg, rest }.
function readLine(sock, ms) {
  return new Promise((resolve, reject) => {
    let buf = Buffer.alloc(0);
    const done = (fn, v) => { clearTimeout(t); sock.off("data", onData); sock.off("close", onClose); sock.off("error", onClose); fn(v); };
    const onData = (d) => {
      buf = Buffer.concat([buf, d]);
      const i = buf.indexOf(10);
      if (i < 0) { if (buf.length > 4096) done(reject, new Error("handshake line too long")); return; }
      let msg = null;
      try { msg = JSON.parse(buf.subarray(0, i).toString("utf8")); } catch {}
      done(resolve, { msg, rest: buf.subarray(i + 1) });
    };
    const onClose = () => done(reject, new Error("the connection closed during the handshake"));
    const t = setTimeout(() => done(reject, new Error("the handshake timed out")), ms);
    sock.on("data", onData);
    sock.once("close", onClose);
    sock.once("error", onClose);
  });
}

async function writeKey(keyPath, key) {
  await fs.unlink(keyPath).catch(() => {}); // never write through something planted there
  const fh = await fs.open(keyPath, "wx", 0o600);
  try { await fh.writeFile(key); } finally { await fh.close(); }
  if (!WIN) await fs.chmod(keyPath, 0o600);
  return key;
}

// The server side of the handshake; resolves the bytes after it, or rejects.
async function serverHandshake(sock, key) {
  const s = crypto.randomBytes(16).toString("hex");
  sock.write(JSON.stringify({ morse: "hello", nonce: s }) + "\n");
  const { msg, rest } = await readLine(sock, HANDSHAKE_MS);
  const c = msg?.nonce;
  if (msg?.morse !== "auth" || typeof c !== "string" || c.length !== 32 || !same(msg.proof, mac(key, "client", s, c))) throw new Error("a client without the Morse key");
  sock.write(JSON.stringify({ morse: "ok", proof: mac(key, "server", s, c) }) + "\n");
  return rest;
}

// The client side: a socket that has proved itself and checked the daemon.
export async function connectAuthed(socketPath, { keyPath = keyPathFor(socketPath), timeout = HANDSHAKE_MS } = {}) {
  const key = (await fs.readFile(keyPath, "utf8")).trim();
  const sock = net.connect(endpoint(socketPath));
  try {
    const hello = readLine(sock, timeout);
    hello.catch(() => {}); // a failed connect is reported below
    await new Promise((resolve, reject) => { sock.once("connect", resolve); sock.once("error", reject); });
    const { msg } = await hello;
    const s = msg?.nonce;
    if (msg?.morse !== "hello" || typeof s !== "string" || s.length !== 32) throw new Error("this isn't a Morse service");
    const c = crypto.randomBytes(16).toString("hex");
    const ok = readLine(sock, timeout);
    sock.write(JSON.stringify({ morse: "auth", nonce: c, proof: mac(key, "client", s, c) }) + "\n");
    const { msg: reply, rest } = await ok;
    if (reply?.morse !== "ok" || !same(reply.proof, mac(key, "server", s, c))) throw Object.assign(new Error("Something other than the Morse service answered on its socket. Morse didn't send it anything."), { code: "NOT_MORSE" });
    if (rest.length) sock.unshift(rest);
    return sock;
  } catch (e) {
    sock.destroy();
    throw e;
  }
}

// Does something accept connections at socketPath?
export function probe(socketPath, { timeout = 800 } = {}) {
  return new Promise((resolve) => {
    const sock = net.connect(endpoint(socketPath));
    let done = false;
    const finish = (alive) => { if (done) return; done = true; try { sock.destroy(); } catch {} resolve(alive); };
    sock.once("connect", () => finish(true));
    sock.once("error", () => finish(false));
    sock.setTimeout(timeout, () => finish(false));
  });
}

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; } };
const running = (msg = "A Morse service is already running.") => Object.assign(new Error(msg), { code: "ALREADY_RUNNING" });

// Locks this process holds or is taking. A lock file with our own pid is
// stale (an earlier process that had the same pid) unless it is in here.
const held = new Set();

// Take the lock, or throw ALREADY_RUNNING. Returns release().
export async function acquireLock(lockPath, socketPath) {
  const id = path.resolve(lockPath);
  if (held.has(id)) throw running();
  held.add(id);
  try { return await takeLock(lockPath, socketPath, id); }
  catch (e) { held.delete(id); throw e; }
}

async function takeLock(lockPath, socketPath, id) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      // The lock appears with our pid already in it (written aside, then
      // linked into place, which fails if a lock is there), so no one reads
      // an empty lock and takes it for a stale one.
      const aside = `${lockPath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
      await fs.writeFile(aside, String(process.pid), { mode: 0o600 });
      try { await fs.link(aside, lockPath); }
      finally { await fs.unlink(aside).catch(() => {}); }
      return async () => {
        // Remove the lock only while it is still ours.
        const pid = Number(await fs.readFile(lockPath, "utf8").catch(() => ""));
        if (pid === process.pid) await fs.unlink(lockPath).catch(() => {});
        held.delete(id);
      };
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
    }
    const pid = Number((await fs.readFile(lockPath, "utf8").catch(() => "")).trim());
    if (pid && pid !== process.pid && alive(pid)) {
      // Its owner is alive. If it answers, it is a daemon; if not, it may be
      // starting: give it a moment before calling it stuck.
      for (let i = 0; i < 15; i++) {
        if (await probe(socketPath)) throw running();
        await new Promise((r) => setTimeout(r, 200));
        if (!alive(pid)) break;
      }
      if (alive(pid)) throw running(`Another Morse (pid ${pid}) holds the lock but isn't answering. Stop it, then start Morse again.`);
    }
    await fs.unlink(lockPath).catch(() => {}); // stale: its owner is gone
  }
  throw running("Couldn't take the Morse service lock.");
}

// Bind a server at socketPath. Throws { code: "ALREADY_RUNNING" } when a live
// daemon holds it. Returns { server, close() }.
export async function listen(socketPath, onConnection, { lockPath = WIN ? null : `${socketPath}.lock`, privateDir = null, log = () => {} } = {}) {
  if (!WIN) {
    const dir = path.dirname(socketPath);
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    if (privateDir && path.resolve(privateDir) === path.resolve(dir)) await fs.chmod(dir, 0o700).catch(() => {});
  }
  const release = lockPath ? await acquireLock(lockPath, socketPath) : async () => {};
  try {
    if (await probe(socketPath)) throw running();
    if (!WIN) {
      // We hold the lock and nothing answers: whatever is there is stale.
      const st = await fs.lstat(socketPath).catch(() => null);
      if (st) {
        if (!st.isSocket()) throw new Error(`${socketPath} exists and is not a socket; move it out of the way.`);
        log("removing stale socket", socketPath);
        await fs.unlink(socketPath);
      }
    }
    // The key is written by the daemon that holds the socket. With a lock
    // (macOS, Linux) that is already us. On Windows the pipe itself is the
    // lock, so the key is written once the pipe is ours: a daemon that loses
    // the race must not replace the winner's key.
    const key = crypto.randomBytes(32).toString("hex");
    if (!WIN) await writeKey(keyPathFor(socketPath), key);
    const server = net.createServer({ allowHalfOpen: false }, (sock) => {
      sock.on("error", () => {});
      serverHandshake(sock, key).then((rest) => {
        onConnection(sock);
        if (rest.length) sock.emit("data", rest);
      }, (e) => { log("refused a connection:", e?.message || e); sock.destroy(); });
    });
    await new Promise((resolve, reject) => {
      server.once("error", (e) => reject(e.code === "EADDRINUSE" ? running() : e));
      server.listen(endpoint(socketPath), () => { server.removeAllListeners("error"); resolve(); });
    });
    server.on("error", (e) => log("socket", e?.message || e));
    if (WIN) {
      try { await writeKey(keyPathFor(socketPath), key); }
      catch (e) { await new Promise((r) => server.close(() => r())); throw e; }
    }
    if (!WIN) await fs.chmod(socketPath, 0o600);
    let closed = false;
    return {
      server,
      async close() {
        if (closed) return; closed = true;
        await new Promise((r) => server.close(() => r()));
        if (!WIN) await fs.unlink(socketPath).catch(() => {});
        await fs.unlink(keyPathFor(socketPath)).catch(() => {});
        await release();
      },
    };
  } catch (e) {
    await release();
    throw e;
  }
}

// A raw connection with no handshake (the service refuses it). Use connectAuthed.
export function connect(socketPath) {
  return net.connect(endpoint(socketPath));
}
