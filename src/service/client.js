// A thin client of the service: connect to the local socket, call methods,
// receive notifications. The `morse` CLI and the desktop shell both use it. No
// business logic lives here.

import { paths } from "../shared/paths.js";
import { connect } from "./transport.js";
import { createPeer } from "./jsonrpc.js";

export function createClient({ socketPath = paths.socket } = {}) {
  let sock = null;
  let peer = null;
  let opening = null;
  const subs = new Set();
  let onClose = () => {};

  const connected = () => !!peer && !peer.closed;

  function open() {
    if (connected()) return Promise.resolve();
    // Concurrent callers share one connection attempt.
    opening ??= new Promise((resolve, reject) => {
      const s = connect(socketPath);
      const p = createPeer({
        send: (line) => s.write(line),
        onNotify: (method, params) => { for (const fn of subs) { try { fn(method, params); } catch {} } },
      });
      s.on("data", (d) => p.feed(d));
      s.once("connect", () => { sock = s; peer = p; opening = null; resolve(); });
      s.once("error", (e) => { p.close("socket error"); if (opening) { opening = null; reject(e); } });
      s.once("close", () => { p.close("socket closed"); if (sock === s) onClose(); });
    });
    return opening;
  }

  async function call(method, params) {
    if (!connected()) await open();
    return peer.request(method, params);
  }

  function on(fn) { subs.add(fn); return () => subs.delete(fn); }

  function close() { try { sock?.end(); } catch {} peer?.close(); }

  return {
    open, call, on, close, connected,
    set onClose(fn) { onClose = fn; },
    get socketPath() { return socketPath; },
  };
}

// Is a daemon up? Connect and ask for status, with a short timeout.
export async function ping({ socketPath = paths.socket, timeout = 1500 } = {}) {
  const client = createClient({ socketPath });
  let timer;
  try {
    const status = await Promise.race([
      client.call("status"),
      new Promise((_, rej) => { timer = setTimeout(() => rej(new Error("timeout")), timeout); }),
    ]);
    return { up: true, status };
  } catch {
    return { up: false, status: null };
  } finally {
    clearTimeout(timer);
    client.close();
  }
}
