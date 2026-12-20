// Logs: one JSON line per event, ids and counts only. Never a conversation,
// a request's text, a tool result, a token or a key.
//
// Lines with `_aws` are CloudWatch Embedded Metric Format: CloudWatch turns
// them into the metrics the alarms in template.yaml watch (namespace Morse,
// no dimensions, so each is one metric): Steps, ServerErrors, Refusals,
// ChargeFailures and CostUsd. IdeaBatches (POST /v1/ideas) has no alarm of its
// own: what ideas cost is in CostUsd, and global.ideasDailyUsd caps it.

const ALLOWED = new Set([
  "event", "userId", "runId", "step", "model", "status", "code", "ms", "credits", "usd", "balance",
  "inputTokens", "cachedTokens", "cacheWriteTokens", "outputTokens", "items", "images", "bytes", "final",
  "cached", "error", "cause", "ip",
]);

export function clean(fields) {
  const out = {};
  for (const [k, v] of Object.entries(fields || {})) {
    if (!ALLOWED.has(k) || v === undefined) continue;
    out[k] = typeof v === "string" ? v.slice(0, 200) : v;
  }
  return out;
}

export function createLog({ write = (line) => console.log(line), metrics = true } = {}) {
  const log = (fields) => write(JSON.stringify(clean(fields)));
  log.metric = (values) => {
    if (!metrics) return;
    const names = Object.keys(values);
    write(JSON.stringify({
      _aws: { Timestamp: Date.now(), CloudWatchMetrics: [{ Namespace: "Morse", Dimensions: [[]], Metrics: names.map((Name) => ({ Name, Unit: Name === "CostUsd" ? "None" : "Count" })) }] },
      ...values,
    }));
  };
  return log;
}

export const silent = Object.assign(() => {}, { metric: () => {} });

export default createLog;
