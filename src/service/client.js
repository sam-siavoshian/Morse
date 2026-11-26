// A thin client of the service: connect to the local socket, call methods,
// subscribe to notifications. Both the `morse` CLI and the desktop shell use
// it. No business logic lives here.

import { paths } from "../shared/paths.js";
import { connect } from "./transport.js";
import { createPeer } from "./jsonrpc.js";

export function createClient({ socketPath = paths.socket } = {}) {
  let sock = null;
  let peer = null;
  const subs = new Set();
  let onClose = () => {};

  function connected() { return !!peer && !peer.closed; }

  function open() {
    if (connected()) return Promise.resolve();
    return new Promise((resolve, reject) => {
      sock = connect(socketPath);
      peer = createPeer({
        send: (line) => sock.write(line),
        onNotify: (method, params) => { for (const fn of subs) { try { fn(method, params); } catch {} } },
        onError: () => {},
      });
      sock.on("data", (d) => peer.feed(d));
      sock.once("connect", () => resolve());
      sock.once("error", (e) => { peer?.close("socket error"); reject(e); });
      sock.once("close", () => { peer?.close("socket closed"); onClose(); });
    });
  }

  async function call(method, params) {
    if (!connected()) await open();
    return peer.request(method, params);
  }

  function on(fn) { subs.add(fn); return () => subs.delete(fn); }

  function close() { try { sock?.end(); } catch {} peer?.close(); }

  return {
    open, call, on, close,
    connected,
    set onClose(fn) { onClose = fn; },
    get socketPath() { return socketPath; },
  };
}

// Is a daemon up? (connect + status, with a short timeout.)
export async function ping({ socketPath = paths.socket, timeout = 1500 } = {}) {
  const client = createClient({ socketPath });
  try {
    const status = await Promise.race([
      client.call("status"),
      new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), timeout)),
    ]);
    return { up: true, status };
  } catch {
    return { up: false, status: null };
  } finally {
    client.close();
  }
}
