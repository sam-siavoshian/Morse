export async function save(req, res, ctx) {
  const body = await req.json();
  const tabs = (Array.isArray(body?.tabs) ? body.tabs : [])
    .filter((t) => t && typeof t.url === "string" && /^https?:|^file:/.test(t.url));
  if (!tabs.length) return res.json({ error: "no tabs to save" }, 400);
  const now = Date.now();
  const name = (typeof body.name === "string" && body.name.trim()) ||
    new Date(now).toLocaleString();
  const r = ctx.db.prepare("INSERT INTO sessions (name, created_at) VALUES (?, ?)").run(name, now);
  const id = Number(r.lastInsertRowid);
  const ins = ctx.db.prepare("INSERT INTO session_tabs (session_id, pos, title, url) VALUES (?, ?, ?, ?)");
  tabs.forEach((t, i) => ins.run(id, i, String(t.title || ""), t.url));
  return { id, name, count: tabs.length };
}

export async function list(req, res, ctx) {
  const sessions = ctx.db.prepare("SELECT id, name, created_at FROM sessions ORDER BY id DESC").all();
  const q = ctx.db.prepare("SELECT title, url FROM session_tabs WHERE session_id = ? ORDER BY pos");
  return { sessions: sessions.map((s) => ({ ...s, tabs: q.all(s.id) })) };
}

export async function remove(req, res, ctx) {
  const id = Number(req.params.id);
  ctx.db.prepare("DELETE FROM session_tabs WHERE session_id = ?").run(id);
  ctx.db.prepare("DELETE FROM sessions WHERE id = ?").run(id);
  return { ok: true };
}
