# Building it the real way

Work the request as the engineering skill says first: understand it, list the
engineering steps, learn the architecture they touch. This skill is how each
step is then built well.

The person asked for a feature in an app they already use. The feature is
only as good as how much it feels like the app always had it. A box that
looks like the app's own view, filled from a lookup that often finds nothing,
is the easy route and a weak result. Take the real route: the app's own
components, fed real data that Morse produces when the app has none. It is
usually harder. Do it anyway, and only fall back when you have shown the real
route can't work: then say plainly what you tried and why it stopped.

## 1. The app's own view, fed at its source

Most views get their data from one place: a request to the vendor's service,
a store, a query cache. Feed the view there and everything the app built
around it works for free: its button turns on, its sync, its seek, its
colours, its empty and loading states.

1. Find the view with `web_inspect` (data-testid, roles, the text it shows).
2. Find its data. `web_endpoints` lists the endpoints the app calls, each with
   the shape it sends and gets back and `sentBy`, the function and script that
   called it: use the app (`ui_act`) and ask again to hear more. Then read that
   code with `web_modules` (or search it for a URL piece, a data-testid, a
   translation key like `noLyrics`, a query key): the module that builds the
   request and the hook that reads it.
3. Hook the data path in a web part, through the kit so revert undoes it:
   wrap the one object that sends the request (not `window.fetch`: apps often
   use their own transport), answer for the cases your feature covers, and
   pass everything else through untouched.
4. Tell the app its data changed (invalidate its query cache key, or emit the
   event it listens for), so the view redraws now.

Draw your own element only for something the app has no view for at all, and
then build it from the app's own classes and CSS variables so it looks native:
`web_theme` (with `root` for the area it goes in) gives the colours with the
variables that hold them, the fonts, and the app's own button, input and row
classes to reuse. Your Morse Backend feature answers in the same shape as the
app's own endpoint for that kind of data (from `web_endpoints`), so the app's
code and yours read it the same way. In a native app, the same rule holds:
a `view` action builds with the app's own toolkit (native skill §2).

## 2. Make the data the app doesn't have

When the app has no data for a case (no lyrics, no transcript, no summary),
produce it instead of hoping a public lookup has it:

- **Its sound**: `target_info` → `forFeatures.appAudio`. When available, a
  feature can hear the app's own sound as it plays (never its files, never
  its encrypted media: Boundaries) and `transcribe` turns it into timed text.
  `.reference/lyrics/` is a complete feature doing exactly this.
- **A service with the person's own key**: `target_info` → `savedKeys` names
  keys they saved (OpenAI, Anthropic, ElevenLabs...). Declare the name in
  `permissions.secrets` and the service's host in `permissions.hosts`; the
  person allows it once.
- **On this computer**: `forFeatures.transcribe` says whether local Whisper
  or a key is ready.

A lookup (a public lyrics site, a public API) is a fine first step that
fills in fast when it finds something. It is not the feature: put the real
source behind it.

## 3. Work like a team

When subagent tools are offered: send an `explore` subagent to search the
app's code and views while you design, and a `backend` subagent to build and
test the backend feature while you wire the client part. Give each a narrow
task and the facts it needs; check what comes back before you build on it.

## 4. A worked example: lyrics for songs that have none (Spotify)

What a great answer looks like:

1. **The view.** Spotify's lyrics page draws lines as
   `[data-testid=lyrics-line]`; its mic button is `[data-testid=lyrics-button]`,
   disabled when a track has no lyrics.
2. **Its data**, found with `web_modules`:
   - lyrics come from `…/color-lyrics/v2/track/<id>/image/…` (a host constant
     in one module), shaped `{ lyrics: { syncType: "LINE_SYNCED", lines:
     [{ startTimeMs, words }], provider, providerDisplayName, … }, colors }`;
   - whether a track has lyrics comes from `metadata/4/track/<gid>`,
     `body.has_lyrics`;
   - requests go through the app's RequestBuilder (from React context), not
     `window.fetch`; two react-query keys cache the answers
     (`["useLyricsAvailability", uri]` and `["lyrics", { uri, … }]`).
3. **The data it lacks**: a backend feature with the `transcribe` capability
   (`.reference/lyrics/`) gets the song's sound while it plays (appAudio),
   turns it into timed lines and keeps them per track.
4. **Feed the view**: the web part wraps the RequestBuilder's `build()` on
   that one instance: for a track the feature has lines for, the lyrics
   request is answered with `LINE_SYNCED` lines and an honest
   `providerDisplayName` ("Transcribed on this computer"), and the metadata
   answer gets `has_lyrics: true`; everything else passes through. Then it
   invalidates the two query keys. Spotify's own button, view, line sync and
   click-to-seek all work. Undo removes the wrapper and invalidates again.
5. **Verify** with a track that had no lyrics: the mic button turns on, the
   lines show in Spotify's view and follow the song.
