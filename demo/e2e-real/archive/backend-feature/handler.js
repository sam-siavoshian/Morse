export async function sync(req, res, ctx) {
  const body = await req.json();
  const items = Array.isArray(body && body.entries) ? body.entries : [];
  const stmt = ctx.db.prepare(
    "INSERT OR IGNORE INTO entries (app_id, at, text, archived_at) VALUES (?, ?, ?, ?)"
  );
  let added = 0;
  for (const e of items) {
    if (!e || e.id == null || typeof e.text !== "string" || !e.text) continue;
    const r = stmt.run(String(e.id), String(e.at || ""), e.text, Date.now());
    added += Number(r.changes);
  }
  const total = ctx.db.prepare("SELECT COUNT(*) AS n FROM entries").get().n;
  return { added, total };
}

export async function remove(req, res, ctx) {
  const r = ctx.db.prepare("DELETE FROM entries WHERE app_id = ?").run(String(req.params.id));
  return { removed: Number(r.changes) };
}

export async function search(req, res, ctx) {
  const q = String((req.query && req.query.q) || "").trim();
  if (!q) {
    const rows = ctx.db.prepare("SELECT app_id, at, text FROM entries ORDER BY at DESC LIMIT 100").all();
    return { results: rows };
  }
  const terms = q.split(/\s+/).slice(0, 8);
  const where = terms.map(() => "text LIKE ? ESCAPE '\\'").join(" AND ");
  const args = terms.map((t) => "%" + t.replace(/[\\%_]/g, "\\$&") + "%");
  const rows = ctx.db
    .prepare(`SELECT app_id, at, text FROM entries WHERE ${where} ORDER BY at DESC LIMIT 100`)
    .all(...args);
  return { results: rows };
}
