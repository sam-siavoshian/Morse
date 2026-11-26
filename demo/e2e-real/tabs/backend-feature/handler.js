const STALE_MS = 45000;

export async function beat(req, res, ctx) {
  const b = await req.json();
  if (!b || !b.tabId || !b.url) return res.json({ error: 'tabId and url required' }, 400);
  const now = Date.now();
  ctx.db.prepare(
    `INSERT INTO live_tabs (tab_id,url,title,seen_at,opened_at) VALUES (?,?,?,?,?)
     ON CONFLICT(tab_id) DO UPDATE SET url=excluded.url,title=excluded.title,seen_at=excluded.seen_at`
  ).run(String(b.tabId), String(b.url), String(b.title || b.url), now, now);
  return { ok: true };
}

export async function gone(req, res, ctx) {
  const b = await req.json();
  if (b && b.tabId) ctx.db.prepare('DELETE FROM live_tabs WHERE tab_id=?').run(String(b.tabId));
  return { ok: true };
}

export async function save(req, res, ctx) {
  const b = (await req.json()) || {};
  const cutoff = Date.now() - STALE_MS;
  ctx.db.prepare('DELETE FROM live_tabs WHERE seen_at<?').run(cutoff);
  const tabs = ctx.db.prepare('SELECT url,title FROM live_tabs ORDER BY opened_at,tab_id').all();
  if (!tabs.length) return res.json({ error: 'no open tabs known' }, 409);
  const name = (b.name && String(b.name).trim()) || new Date().toLocaleString();
  const r = ctx.db.prepare('INSERT INTO sessions (name,created_at) VALUES (?,?)').run(name, Date.now());
  const sid = Number(r.lastInsertRowid);
  const ins = ctx.db.prepare('INSERT INTO session_tabs (session_id,pos,url,title) VALUES (?,?,?,?)');
  tabs.forEach((t, i) => ins.run(sid, i, t.url, t.title));
  return { ok: true, id: sid, name, count: tabs.length };
}

export async function list(req, res, ctx) {
  const rows = ctx.db.prepare('SELECT id,name,created_at FROM sessions ORDER BY id DESC').all();
  const q = ctx.db.prepare('SELECT url,title FROM session_tabs WHERE session_id=? ORDER BY pos');
  return { sessions: rows.map(s => ({ ...s, tabs: q.all(s.id) })) };
}

export async function remove(req, res, ctx) {
  ctx.db.prepare('DELETE FROM session_tabs WHERE session_id=?').run(Number(req.params.id));
  ctx.db.prepare('DELETE FROM sessions WHERE id=?').run(Number(req.params.id));
  return { ok: true };
}
