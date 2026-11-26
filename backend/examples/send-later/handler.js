// Send Later: a full-stack feature for a chat app that has no scheduled send.
//
//   client part (client.js, runs in the app)      this feature (Morse Backend)
//   ───────────────────────────────────────       ─────────────────────────────
//   POST /messages {conversation,text,sendAt} ──► row in ctx.db, job "deliver" at sendAt
//                                                 ... time passes, restarts survive ...
//   GET /_morse/events?channel=due  ◄──────────── deliver(): status=due, ctx.push("due", msg)
//   sends it through the app itself
//   POST /messages/:id/sent  ──────────────────► status=sent
//
// "sweep" runs every 5 minutes: it pushes again anything due but unconfirmed
// for 2+ minutes (the app was closed when it fell due) and deletes finished
// messages after 30 days. The feature never contacts the chat service.

const REPUSH_AFTER_MS = 2 * 60_000;
const KEEP_FINISHED_MS = 30 * 86_400_000;

const view = (r) => r && ({
  id: r.id, conversation: r.conversation, conversationTitle: r.conversation_title ?? null, text: r.text,
  sendAt: r.send_at, status: r.status, createdAt: r.created_at, dueAt: r.due_at, sentAt: r.sent_at,
});
const get = (ctx, id) => ctx.db.prepare("SELECT * FROM messages WHERE id = ?").get(Number(id));

function parseTime(v) {
  const t = typeof v === "number" ? v : Date.parse(v);
  return Number.isFinite(t) ? t : null;
}

export async function create(req, res, ctx) {
  const b = req.json() || {};
  const conversation = typeof b.conversation === "string" ? b.conversation.trim() : "";
  const text = typeof b.text === "string" ? b.text : "";
  const sendAt = parseTime(b.sendAt);
  if (!conversation || !text.trim() || sendAt == null) return res.json({ error: "conversation, text and sendAt (ISO date or epoch ms) are required" }, 400);
  if (text.length > 20_000) return res.json({ error: "text is too long" }, 413);
  const { lastInsertRowid } = ctx.db.prepare("INSERT INTO messages (conversation, conversation_title, text, send_at, created_at) VALUES (?, ?, ?, ?, ?)")
    .run(conversation, typeof b.conversationTitle === "string" ? b.conversationTitle : null, text, sendAt, Date.now());
  const id = Number(lastInsertRowid);
  await ctx.jobs.schedule("deliver", { id }, { at: sendAt, key: `msg:${id}` });
  res.json(view(get(ctx, id)), 201);
}

export function list(req, res, ctx) {
  const { conversation, status } = req.query;
  const rows = ctx.db.prepare(`SELECT * FROM messages WHERE (?1 IS NULL OR conversation = ?1) AND (?2 IS NULL OR status = ?2) ORDER BY send_at LIMIT 500`)
    .all(conversation ?? null, status ?? null);
  res.json({ messages: rows.map(view) });
}

export async function update(req, res, ctx) {
  const row = get(ctx, req.params.id);
  if (!row) return res.json({ error: "no such message" }, 404);
  if (row.status !== "scheduled") return res.json({ error: `message is already ${row.status}` }, 409);
  const b = req.json() || {};
  const text = typeof b.text === "string" && b.text.trim() ? b.text : row.text;
  const sendAt = b.sendAt != null ? parseTime(b.sendAt) : row.send_at;
  if (sendAt == null) return res.json({ error: "sendAt must be an ISO date or epoch ms" }, 400);
  ctx.db.prepare("UPDATE messages SET text = ?, send_at = ? WHERE id = ?").run(text, sendAt, row.id);
  // Same key: this replaces the pending job rather than adding a second one.
  await ctx.jobs.schedule("deliver", { id: row.id }, { at: sendAt, key: `msg:${row.id}` });
  res.json(view(get(ctx, row.id)));
}

export async function cancel(req, res, ctx) {
  const row = get(ctx, req.params.id);
  if (!row) return res.json({ error: "no such message" }, 404);
  if (row.status === "sent") return res.json({ error: "message was already sent" }, 409);
  ctx.db.prepare("UPDATE messages SET status = 'cancelled' WHERE id = ?").run(row.id);
  await ctx.jobs.cancel(`msg:${row.id}`);
  res.json(view(get(ctx, row.id)));
}

// The client part sent it through the app. Idempotent.
export function markSent(req, res, ctx) {
  const row = get(ctx, req.params.id);
  if (!row) return res.json({ error: "no such message" }, 404);
  if (row.status === "cancelled") return res.json({ error: "message was cancelled" }, 409);
  if (row.status !== "sent") ctx.db.prepare("UPDATE messages SET status = 'sent', sent_at = ? WHERE id = ?").run(Date.now(), row.id);
  res.json(view(get(ctx, row.id)));
}

// Everything due and not yet confirmed: what a client part catches up on when it starts.
export function due(req, res, ctx) {
  res.json({ messages: ctx.db.prepare("SELECT * FROM messages WHERE status = 'due' ORDER BY send_at").all().map(view) });
}

// Job: the message's time has come.
export async function deliver(job, ctx) {
  const row = get(ctx, job.payload.id);
  if (!row || row.status !== "scheduled") return { skipped: row ? row.status : "missing" };
  const now = Date.now();
  ctx.db.prepare("UPDATE messages SET status = 'due', due_at = ?, pushed_at = ? WHERE id = ?").run(now, now, row.id);
  await ctx.push("due", view(get(ctx, row.id)));
  return { pushed: row.id };
}

// Recurring job (feature.json "schedules").
export async function sweep(job, ctx) {
  const now = Date.now();
  const stale = ctx.db.prepare("SELECT * FROM messages WHERE status = 'due' AND pushed_at < ?").all(now - REPUSH_AFTER_MS);
  for (const row of stale) {
    ctx.db.prepare("UPDATE messages SET pushed_at = ? WHERE id = ?").run(now, row.id);
    await ctx.push("due", view(row));
  }
  const { changes } = ctx.db.prepare("DELETE FROM messages WHERE status IN ('sent','cancelled') AND created_at < ?").run(now - KEEP_FINISHED_MS);
  return { repushed: stale.length, deleted: Number(changes) };
}
