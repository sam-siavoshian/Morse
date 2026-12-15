// Synced lyrics for a track that has none.
//
// Morse hears the app while it plays (capability app_audio, allowed by the
// person once for this feature and app) and posts each chunk here, the route
// feature.json names in "audio", with its position in the track. This feature
// transcribes ONLY those posted bytes (its manifest declares no outbound
// hosts, so ctx.fetch refuses every host) and keeps the timed lines.
//
// POST   /f/lyrics/transcribe?track=<id>&offset=<seconds>&duration=<seconds>&lang=<xx>   body: audio (Content-Type audio/*)
//        -> { trackId, provider, language, lines:[{ start, end, text, words? }] }   (times in track seconds)
// GET    /f/lyrics/lyrics/:track   -> the lines so far, or 404
// DELETE /f/lyrics/lyrics/:track   -> forget them

const key = (track) => `track:${track}`;
const round = (n) => Math.round(Number(n) * 1000) / 1000;

export async function transcribe(req, res, ctx) {
  const trackId = String(req.query.track || "").trim();
  if (!trackId || trackId.length > 200) return res.json({ error: "track query param required (at most 200 characters)" }, 400);
  const audio = req.bytes();
  if (!audio.length) return res.json({ error: "empty audio body" }, 400);
  const offset = Math.max(0, Number(req.query.offset) || 0);

  ctx.log(`transcribing ${audio.length} bytes of track ${trackId} at ${offset}s`);
  const result = await ctx.capabilities.transcribe(audio, { mime: req.headers["content-type"] || "audio/wav", language: req.query.lang });
  // Whisper on music: drop what is most likely not singing (no speech, or a
  // repeated loop it made up over an instrumental).
  const sung = (s) => s.text && s.text.trim() && !(s.no_speech_prob > 0.6) && !(s.compression_ratio > 2.4);
  const fresh = (result.segments || []).filter(sung).map((s) => ({
    start: round(offset + s.start), end: round(offset + s.end), text: s.text,
    ...(s.words ? { words: s.words.map((w) => ({ word: w.word, start: round(offset + w.start), end: round(offset + w.end) })) } : {}),
  }));

  // Merge: this chunk replaces whatever an earlier post had for the same span.
  const span = fresh.length ? [fresh[0].start, fresh[fresh.length - 1].end] : null;
  const prev = (await ctx.kv.get(key(trackId)))?.lines || [];
  const kept = span ? prev.filter((l) => l.end <= span[0] || l.start >= span[1]) : prev;
  const lines = [...kept, ...fresh].sort((a, b) => a.start - b.start);

  const record = { trackId, provider: result.provider, language: result.language || null, lines, updatedAt: Date.now() };
  await ctx.kv.set(key(trackId), record);
  res.json(record);
}

export async function getLyrics(req, res, ctx) {
  const rec = await ctx.kv.get(key(req.params.track));
  if (!rec) return res.json({ error: "no lyrics for this track yet", trackId: req.params.track }, 404);
  res.json(rec);
}

export async function clear(req, res, ctx) {
  await ctx.kv.delete(key(req.params.track));
  res.json({ ok: true, trackId: req.params.track });
}
