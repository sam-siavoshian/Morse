// Synced lyrics for a track that has none.
//
// IMPORTANT (project boundary): this feature transcribes ONLY the audio bytes
// the client posts to it — audio the user is already playing, captured on the
// client side. It must not, and cannot, reach out to a streaming service: its
// manifest declares no outbound hosts, so ctx.fetch would refuse every host.
//
// POST /f/lyrics/transcribe?track=<id>   body: raw audio (audio/* content-type)
//     -> { trackId, provider, lines: [{ start, end, text, words? }] }, cached.
// GET  /f/lyrics/lyrics/:track           -> cached lines, or 404.
// DELETE /f/lyrics/lyrics/:track         -> forget a track's lyrics.

export async function transcribe(req, res, ctx) {
  const trackId = (req.query.track || "").trim();
  if (!trackId) return res.json({ error: "track query param required" }, 400);
  const audio = req.bytes();
  if (!audio.length) return res.json({ error: "empty audio body" }, 400);

  ctx.log(`transcribing ${audio.length} bytes for track ${trackId}`);
  const mime = req.headers["content-type"] || "audio/wav";
  const result = await ctx.capabilities.transcribe(audio, { mime, language: req.query.lang });

  const lines = (result.segments || [])
    .map((s) => ({ start: round(s.start), end: round(s.end), text: s.text, ...(s.words ? { words: s.words.map((w) => ({ word: w.word, start: round(w.start), end: round(w.end) })) } : {}) }))
    .filter((l) => l.text);

  const record = { trackId, provider: result.provider, language: result.language || null, lines, updatedAt: Date.now() };
  await ctx.kv.set(`track:${trackId}`, record);
  res.json(record);
}

export async function getLyrics(req, res, ctx) {
  const rec = await ctx.kv.get(`track:${req.params.track}`);
  if (!rec) return res.json({ error: "no lyrics cached for this track", trackId: req.params.track }, 404);
  res.json(rec);
}

export async function clear(req, res, ctx) {
  await ctx.kv.delete(`track:${req.params.track}`);
  res.json({ ok: true, trackId: req.params.track });
}

const round = (n) => Math.round(Number(n) * 1000) / 1000;
