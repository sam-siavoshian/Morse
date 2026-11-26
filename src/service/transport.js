// The local socket under the service: a Unix domain socket on macOS and Linux,
// a named pipe on Windows.
//
// Single instance per user: a pid lock file is taken with O_EXCL before the
// socket is bound, so two daemons started at once cannot both win (the loser
// gets ALREADY_RUNNING). A lock or socket left by a daemon that died is
// recovered: the lock's pid is gone, or the socket does not answer.
//
// Only this user can connect: the socket's folder is 0700 when it is the Morse
// folder, and the socket itself is 0600.

import net from "node:net";
import { promises as fs } from "node:fs";
import path from "node:path";
import { windowsPipe } from "../shared/paths.js";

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

// Take the lock, or throw ALREADY_RUNNING. Returns release().
export async function acquireLock(lockPath, socketPath) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fh = await fs.open(lockPath, "wx", 0o600);
      await fh.writeFile(String(process.pid));
      await fh.close();
      return async () => {
        // Remove the lock only while it is still ours.
        const pid = Number(await fs.readFile(lockPath, "utf8").catch(() => ""));
        if (pid === process.pid) await fs.unlink(lockPath).catch(() => {});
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
    const server = net.createServer({ allowHalfOpen: false }, onConnection);
    await new Promise((resolve, reject) => {
      server.once("error", (e) => reject(e.code === "EADDRINUSE" ? running() : e));
      server.listen(endpoint(socketPath), () => { server.removeAllListeners("error"); resolve(); });
    });
    server.on("error", (e) => log("socket", e?.message || e));
    if (!WIN) await fs.chmod(socketPath, 0o600);
    let closed = false;
    return {
      server,
      async close() {
        if (closed) return; closed = true;
        await new Promise((r) => server.close(() => r()));
        if (!WIN) await fs.unlink(socketPath).catch(() => {});
        await release();
      },
    };
  } catch (e) {
    await release();
    throw e;
  }
}

export function connect(socketPath) {
  return net.connect(endpoint(socketPath));
}
