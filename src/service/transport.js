// The local socket under the service: a Unix domain socket (0600) on macOS and
// Linux, a named pipe on Windows. Single instance per user, with stale-socket
// recovery: if the socket file is there but nothing answers, it is removed and
// re-bound, so a crashed daemon never blocks the next start.

import net from "node:net";
import { promises as fs, existsSync } from "node:fs";
import path from "node:path";

const WIN = process.platform === "win32";

// Is another live daemon already listening here? Resolves true if a connection
// is accepted, false if refused/absent (stale or free).
export function probe(socketPath, { timeout = 800 } = {}) {
  return new Promise((resolve) => {
    const sock = net.connect(socketPath);
    let done = false;
    const finish = (alive) => { if (done) return; done = true; try { sock.destroy(); } catch {} resolve(alive); };
    sock.once("connect", () => finish(true));
    sock.once("error", () => finish(false));
    sock.setTimeout(timeout, () => finish(false));
  });
}

// Bind a server at socketPath, recovering a stale socket. Throws EADDRINUSE-like
// RpcError semantics via a plain Error with code "ALREADY_RUNNING" if a live
// daemon holds it.
export async function listen(socketPath, onConnection, { log = () => {} } = {}) {
  if (!WIN) {
    await fs.mkdir(path.dirname(socketPath), { recursive: true }).catch(() => {});
    if (existsSync(socketPath)) {
      if (await probe(socketPath)) { const e = new Error("A Morse service is already running."); e.code = "ALREADY_RUNNING"; throw e; }
      log("removing stale socket", socketPath);
      await fs.unlink(socketPath).catch(() => {});
    }
  } else if (await probe(socketPath)) {
    const e = new Error("A Morse service is already running."); e.code = "ALREADY_RUNNING"; throw e;
  }

  const server = net.createServer({ allowHalfOpen: false }, onConnection);
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => { server.removeListener("error", reject); resolve(); });
  });
  // Only this user may open the socket.
  if (!WIN) await fs.chmod(socketPath, 0o600).catch(() => {});
  return server;
}

export function connect(socketPath) {
  return net.connect(socketPath);
}

export async function removeSocket(socketPath) {
  if (WIN) return;
  await fs.unlink(socketPath).catch(() => {});
}
