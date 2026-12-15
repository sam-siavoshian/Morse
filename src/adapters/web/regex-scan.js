// One model-written pattern over one source, inside a vm context with a hard
// timeout (V8 stops even a regex that backtracks for ever), on at most
// SCAN_MAX characters. Runs in regex-worker.js, never on the service's main
// thread or in the app's page. Throws an error with code "too_slow" past its time.

import vm from "node:vm";

export const SCAN_MAX = 400_000;
export const SCAN_TIMEOUT_MS = 1000;
export const TOO_SLOW = "That pattern took too long; make it simpler.";
const AROUND = 120;

const SCAN = new vm.Script(`(() => {
  const re = new RegExp(pattern, flags); const ex = []; let m, total = 0;
  while ((m = re.exec(text))) {
    total++;
    if (ex.length < 3) ex.push(text.slice(Math.max(0, m.index - around), Math.min(text.length, m.index + m[0].length + around)));
    if (m[0].length === 0) re.lastIndex++;
    if (total >= 1000) break;
  }
  return { out: ex, total };
})()`);

export function regexScan(src, q, { timeoutMs = SCAN_TIMEOUT_MS } = {}) {
  const ctx = vm.createContext({ text: String(src ?? "").slice(0, SCAN_MAX), pattern: String(q.query), flags: q.caseSensitive ? "g" : "gi", around: q.excerpt ?? AROUND });
  try {
    const r = SCAN.runInContext(ctx, { timeout: timeoutMs });
    return { out: [...r.out], total: r.total };
  } catch (e) {
    if (e?.code === "ERR_SCRIPT_EXECUTION_TIMEOUT") throw Object.assign(new Error(TOO_SLOW), { code: "too_slow" });
    throw e;
  }
}
