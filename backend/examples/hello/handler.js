// The smallest real feature. Each export is a route handler named by
// feature.json. Signature: (req, res, ctx).
//   req  — { method, path, params, query, headers, length,
//            bytes(), text(), json(), stream() }
//   res  — json(obj,status?) · text() · binary(buf,type?) · empty(status?)
//          · sse() -> { send, comment, close } · stream(type) -> { write, end }
//          · status(n)/header(k,v) chainable. (Returning a value also sends JSON.)
//   ctx  — id, limits, log, kv, blob, fetch, secrets, capabilities, jobs, signal

export function ping(req, res) {
  res.json({ ok: true, feature: "hello", at: Date.now() });
}

export async function echo(req, res) {
  res.json({ youSent: req.json(), method: req.method, query: req.query });
}

// Per-feature kv is private to this feature and survives reloads.
export async function count(req, res, ctx) {
  const n = ((await ctx.kv.get("n")) || 0) + 1;
  await ctx.kv.set("n", n);
  res.json({ count: n });
}

export function greet(req, res) {
  res.json({ hello: req.params.name });
}
