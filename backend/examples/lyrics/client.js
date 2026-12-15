// The client half of Synced Lyrics: the code a mod's web part runs inside the
// music app. It is not loaded by the Morse Backend; it ships here so the two
// halves stay together. Adapt `app` to the app in front (Spotify, a web player…):
//
//   <this file's source>
//   const ly = startLyrics(morse, "lyrics", {
//     now: () => ({ track, positionMs, playing }),       // read from the app's own player state
//     hasLyrics: (track) => boolean,                      // whether the app already has lyrics for it
//     show: (track, lines) => { ... },                    // put lines into the app's OWN lyrics view
//   });
//   morse.cleanup(() => ly.stop());
//
// How it works: while a track the app has no lyrics for is playing, it tells
// Morse where playback is (morse.audio(id).start / mark / stop). Morse hears the
// app (only this app, only while the person allowed this feature) and posts
// what it heard to the feature's /transcribe route; this polls the feature for
// the lines so far and hands them to `show`. Lines come in as the song plays:
// a part not yet heard has no lines yet.

function startLyrics(morse, featureId, app, { everyMs = 1000, pollMs = 5000 } = {}) {
  const audio = morse.audio(featureId);
  const backend = morse.backend(featureId);
  let last = null, listening = false, stopped = false, lastPoll = 0, shownFor = null, shownCount = -1;

  async function tick() {
    if (stopped) return;
    let s;
    try { s = app.now(); } catch { s = null; }
    const wanted = s && s.track && !app.hasLyrics(s.track);
    try {
      if (!wanted) {
        if (listening) { listening = false; await audio.stop(); }
      } else if (!listening) {
        listening = true;
        await audio.start({ track: s.track, positionMs: Math.round(s.positionMs), playing: s.playing !== false });
      } else if (!last || last.track !== s.track || last.playing !== s.playing || Math.abs((last.positionMs + (s.playing ? everyMs : 0)) - s.positionMs) > 1500) {
        // A new track, a pause or play, or a seek: Morse starts counting from here.
        await audio.mark({ track: s.track, positionMs: Math.round(s.positionMs), playing: s.playing !== false });
      }
    } catch (e) { listening = false; if (app.onError) app.onError(e); }
    last = s;
    if (wanted && Date.now() - lastPoll > pollMs) {
      lastPoll = Date.now();
      const r = await backend.get(`/lyrics/${encodeURIComponent(s.track)}`).catch(() => null);
      const lines = r && r.ok && r.body && Array.isArray(r.body.lines) ? r.body.lines : null;
      if (lines && (shownFor !== s.track || shownCount !== lines.length)) { shownFor = s.track; shownCount = lines.length; app.show(s.track, lines); }
    }
  }

  const timer = setInterval(() => { tick(); }, everyMs);
  tick();
  return {
    stop() { stopped = true; clearInterval(timer); if (listening) audio.stop().catch(() => {}); },
  };
}
