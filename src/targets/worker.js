// The targets area in its own thread, for the service. Finding and
// classifying apps runs programs and waits for them (PowerShell on Windows,
// often seconds), and the watcher lists every app in the background: in the
// service's own thread that froze it, so a request as simple as turning a
// change off waited until the listing was done. Here it only holds this
// thread. One thread for the service's lifetime, so its classification cache
// (index.js) stays warm.
//
// Messages: { id, op, args } in; { id, ok, value } or { id, ok: false, error } out.

import { parentPort } from "node:worker_threads";
import * as targets from "./index.js";

const host = targets.createHost();
const ops = {
  list: () => targets.list(),
  windowed: () => targets.windowed(),
  fromPid: (pid) => targets.fromPid(pid),
  frontmost: () => targets.frontmost(),
  processes: () => host.process.listProcesses(),
};

parentPort.on("message", async ({ id, op, args = [] }) => {
  try {
    if (!ops[op]) throw new Error(`no targets op "${op}"`);
    parentPort.postMessage({ id, ok: true, value: await ops[op](...args) });
  } catch (e) {
    parentPort.postMessage({ id, ok: false, error: String(e?.message || e) });
  }
});
