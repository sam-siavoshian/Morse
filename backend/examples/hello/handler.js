// The smallest real feature, and a template. Each export named in
// feature.json is a route handler: (req, res, ctx). See backend/README.md for
// the whole contract (req, res, ctx.db, ctx.kv, ctx.blob, ctx.jobs, ctx.push,
// ctx.fetch, ctx.secrets, ctx.capabilities).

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
