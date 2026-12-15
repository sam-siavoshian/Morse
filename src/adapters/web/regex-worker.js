// The worker thread web_modules searches with (index.js createScanner): each
// message is { id, items: [{ id, src }], q }; the answer { id, results } or
// { id, error }. A scan past its time ends the message with "too_slow".

import { parentPort } from "node:worker_threads";
import { regexScan } from "./regex-scan.js";

parentPort.on("message", ({ id, items, q }) => {
  try {
    const results = [];
    for (const it of items || []) {
      const { out, total } = regexScan(it.src, q);
      results.push({ id: it.id, out, total });
    }
    parentPort.postMessage({ id, results });
  } catch (e) {
    parentPort.postMessage({ id, error: e?.code === "too_slow" ? "too_slow" : String(e?.message || e) });
  }
});
