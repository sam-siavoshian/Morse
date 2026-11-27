function totals(ctx) {
  const r = ctx.db.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(value),0) AS total FROM entries").get();
  return { count: r.n, total: r.total };
}

export async function add(req, res, ctx) {
  const b = await req.json();
  const expression = String(b.expression ?? "").slice(0, 500);
  const result = String(b.result ?? "").slice(0, 200);
  // accept "1,234.5" / "1 234.5" style display strings
  const num = parseFloat(result.replace(/[\s,]/g, ""));
  const value = Number.isFinite(num) ? num : null;
  const info = ctx.db
    .prepare("INSERT INTO entries (expression, result, value, at) VALUES (?,?,?,?)")
    .run(expression, result, value, Date.now());
  const t = totals(ctx);
  ctx.push("entry", { id: Number(info.lastInsertRowid), expression, result, ...t });
  res.json({ id: Number(info.lastInsertRowid), ...t });
}

export async function list(req, res, ctx) {
  const rows = ctx.db.prepare("SELECT id, expression, result, value, at FROM entries ORDER BY id").all();
  res.json({ entries: rows, ...totals(ctx) });
}

export async function summary(req, res, ctx) {
  const rows = ctx.db.prepare("SELECT id, expression, result FROM entries ORDER BY id DESC LIMIT 15").all().reverse();
  const t = totals(ctx);
  const lines = rows.map((r) => `${r.expression} = ${r.result}`);
  res.json({ ...t, lines, text: lines.join("\n") + (rows.length ? "\n" : "") + `Total: ${t.total} (${t.count} calculations)` });
}

export async function clear(req, res, ctx) {
  ctx.db.exec("DELETE FROM entries");
  res.json(totals(ctx));
}
