# Skill: the Morse Backend

Read this whenever the feature you are building needs a server, a database,
background work, or pushes to the client — anything beyond cosmetics. It teaches
the whole backend half of a Morse feature: what the Morse Backend is, how it is
started, how you talk to it, how you self-host a feature on it, how to add an
endpoint, and how the client part of the mod (web or native) reaches it. It is
accurate to the running code; follow it over guesswork. The full reference is
`.reference/backend-README.md` in your workspace, and `.reference/send-later/`
is a complete feature to copy from.

## 1. What the Morse Backend is

A Morse feature has up to three pieces: a **client part** inside the app, a
**backend feature** on the Morse Backend, and the **data** that feature keeps.
The Morse Backend is a separate little server Morse runs on the person's own
machine for the features they add.

- It listens on `127.0.0.1` only, behind a per-install bearer token. A web page
  cannot read it (no CORS); loopback `Host`/`Origin` are required.
- It runs in Docker when available, else as a plain Node child process — same
  code, same API. Zero npm deps; `node:http`, `node:sqlite`, `node:worker_threads`.
- A **feature** is a folder with `feature.json`, a handler module, and optional
  SQL migrations. Each feature gets its own SQLite database, a key-value store,
  blobs, persisted jobs, a push channel to its client, and — only if declared —
  outbound hosts, secrets, and the `transcribe` capability. Features run one per
  worker thread and are isolated from one another's stores.

Use the backend when the feature needs state that outlives a page, logic that
must run when the app is closed, scheduled/recurring work, calls to a third-party
API with a secret, or transcription. A purely cosmetic change needs no backend.

## 2. Starting the server — Morse starts it, not you

Morse's backend manager (`src/backend`) owns
the lifecycle: it calls `ensureRunning()` the first time any feature is
deployed, picks Docker or process mode, mints and 0600-stores the token, waits
for `/health`, and hands your mod's backend part the `{ url, token }`. Deploying
a feature (below) is what brings the server up.

## 3. Communicating with the server — your three tools

From inside Morse you reach the backend only through these `morse` tools:

- `backend_deploy_feature({ dir })` — deploy (or redeploy) a feature folder from
  your workspace. Returns `{ ok, id, permissions }`. A failed deploy is an error
  that lists every problem (bad `feature.json`, missing export, failed
  migration); fix and deploy again. The previous version keeps serving on failure.
- `backend_call({ feature, path, method?, body?, headers? })` — call one route of
  a deployed feature exactly as the client part would, and get
  `{ ok, status, contentType, body }` (a JSON reply's `body` is already parsed).
  Use it to exercise every route, to read stored data back, and to read the push
  feed with `GET /_morse/events?since=0`.
- `backend_logs({ feature, limit? })` — recent `ctx.log`/`console` output, thrown
  errors, crashes, timeouts, failed jobs.

Under the hood the server's HTTP API is: `GET /health`, `GET /features`,
`PUT /features/:id` (deploy `{ files }`), `DELETE /features/:id`,
`GET /features/:id/logs`, `GET /features/:id/jobs`, and `ANY /f/:id/<path>` routed
to the feature. You call it through the tools above, never with raw HTTP.

## 4. Self-hosting a feature — the folder layout

Write the folder in your workspace as `<id>/`:

```
<id>/
  feature.json            manifest: id, title, handler, routes, jobs, schedules,
                          database, permissions, limits
  handler.js              route exports (req,res,ctx) and job exports (job,ctx)
  migrations/
    001_init.sql          schema, applied in filename order, each once, in a txn
```

`feature.json` (id must equal the folder name, `[a-z0-9][a-z0-9_-]{0,63}`):

```jsonc
{
  "id": "send-later",
  "title": "Send Later",
  "handler": "handler.js",
  "routes": [ { "method": "POST", "path": "/messages", "handler": "create" } ],
  "jobs": ["deliver", "sweep"],                       // exports runnable as jobs
  "schedules": [ { "job": "sweep", "every": "5m" } ], // recurring, "10s".."1d"
  "database": { "migrations": "migrations" },         // or `true` for empty db
  "permissions": { "hosts": [], "secrets": [], "capabilities": [] },
  "limits": { "bodyBytes": 65536, "timeoutMs": 10000, "memoryMb": 64 }
}
```

A feature needs at least one route or job. Limits default to 8 MiB / 30 s /
256 MB, capped at 64 MiB / 5 min / 1024 MB. **Declare only what the feature
needs** in `permissions` — the person sees it. `hosts` are the only hostnames
`ctx.fetch` may reach; `secrets` the only names `ctx.secrets.get` may read;
`capabilities` lists only what the feature uses: `"transcribe"`, `"notify"`
(system notifications), `"app_audio"`, or empty.

**Migrations.** Add `migrations/NNN_name.sql`, applied in order, each once,
recorded in `_morse_migrations`. Never edit an applied file (the deploy is
refused) — add a new one. Before each new version deploys, Morse backs up
the feature's code and data (the deploy answers with `backup`). If a
migration lost the person's data, `backend_backups action=restore` with
that name puts code and data back as they were; then fix the migration and
deploy again, and say so in your report.

## 5. Adding an endpoint

An endpoint is one line in `routes` plus one exported handler. Route `path` is
served under `/f/<id>` with `:name` params and a trailing `/*` wildcard; the
`handler` names the export.

```jsonc
// feature.json → routes
{ "method": "GET", "path": "/notes/:track", "handler": "notesForTrack" }
```

```js
// handler.js
export async function notesForTrack(req, res, ctx) {
  const row = ctx.db.prepare("SELECT body FROM notes WHERE track = ?").get(req.params.track);
  res.json({ body: row?.body ?? null });            // or `return { body: ... }`
}
```

Redeploy with `backend_deploy_feature`, then `backend_call` the new route
(including a write followed by a read of the stored data) to prove it works.

## 6. The handler API

**Route handler** `export async function name(req, res, ctx)`:
- `req`: `method`, `path`, `params`, `query`, `headers`, `length`, and body
  readers `bytes()`, `text()`, `json()` (up to `limits.bodyBytes`).
- `res`: `json(value, status?, headers?)`, `text(...)`, `binary(buf, type?)`,
  `empty(status?)`, chainable `status(n)`/`header(k,v)`; `sse()` and
  `stream(type)` for streamed replies. Returning a value sends it as JSON;
  returning nothing sends 204.

**Job handler** `export async function name(job, ctx)`: `job` is
`{ id, job, payload, key, attempt, scheduledAt }`. Jobs survive restarts and a
job that was mid-run when the server stopped runs again — **make jobs safe to
repeat (idempotent)**. A throw retries with backoff until `attempts` run out.

**`ctx`** (everything except `ctx.db` is async):

| member | what |
|---|---|
| `ctx.db` | the feature's own SQLite (`node:sqlite` `DatabaseSync`), synchronous: `prepare(sql).run/get/all(...)`, `exec(sql)`. Only with `database` declared. Full-text search works: `CREATE VIRTUAL TABLE notes_fts USING fts5(body)` in a migration, then `... WHERE notes_fts MATCH ?`. Look inside it with `backend_db` |
| `ctx.vectors(name, { embed? })` | search by meaning, kept in `ctx.db` (needs `database`): `put(id, vector, meta)`, `putMany([{ id, vector, meta }])`, `search(vector, { limit, filter(meta, id), minScore })` → `[{ id, score, meta }]` nearest first, `get`, `delete`, `count`, `clear`. `putText(id, text, meta)` and `searchText(query, opts)` make the vectors with `embed(texts) -> vectors`: by default `ctx.ai.embed` (needs `"local_ai"`); with the person's key, pass an `embed` that calls the service through `ctx.fetch`. Fast to about 100,000 vectors |
| `ctx.kv` | `get/set/delete/list(prefix)`; JSON values, 1 MiB each, 64 MiB/feature |
| `ctx.blob` | `put/get/delete/list(prefix)`; Buffers, 64 MiB each |
| `ctx.jobs` | `schedule(job, payload, { at\|delayMs, key, attempts }) -> id`; a `key` replaces that key's pending job. `cancel/get/list` |
| `ctx.push(channel, data)` | deliver an event to the feature's client part → `seq`. Channel `[a-zA-Z0-9_.:-]{1,64}`, 256 KiB/event, newest 1000 kept 7 days |
| `ctx.notify(title, body)` or `ctx.notify({ title, body, tag })` | only with `"notify"`: a system notification for the person, even with the app closed (a job's "the price dropped", "your build failed"). Title up to 80 characters, body up to 300, 5 a minute at most (more throw). A click opens Morse's Features page. Use it for what the person would want to hear about now, never for every change |
| `ctx.fetch(url, init)` | only `permissions.hosts`, 64 MiB cap; `{ status, ok, headers, text(), json(), bytes() }` |
| `ctx.secrets.get(name)` | only names in `permissions.secrets` that the person allowed this feature: a key they saved (`target_info.savedKeys`, e.g. `openai_api_key`) or one they type when asked. Never return, log or send it anywhere but its own service: logs and replies have keys wiped |
| `ctx.capabilities.transcribe(audio, { mime, language, prompt })` | only with `"transcribe"`; the person picks the provider |
| hearing the app (`"app_audio"`) | with `"app_audio"` in capabilities and `"audio": "/<your POST route>"` in feature.json, Morse hears ONLY the app this feature adds to, as it plays (its sound output, never its files or decoding), once the person allows it, and POSTs WAV chunks (16 kHz mono, ~30 s, 2 s overlap) to that route as `?track=<id>&offset=<s>&duration=<s>`. The web part drives it: `morse.audio(id).start({ track, positionMs })`, `.mark({ track, positionMs, playing })` on play, pause, seek or a new track, `.stop()`. macOS 14.2+ only (`target_info.forFeatures.appAudio`). Model on `.reference/lyrics` (feature + `client.js`) |
| `ctx.log(...)`, `ctx.signal`, `ctx.id`, `ctx.limits` | logs; abort on disconnect; identity/limits |

## 7. Client part → backend, the Electron / web pattern

When the client part is a **web part** (`{ kind:"web", js }`) inside a Chromium
renderer — Electron, CEF, a browser, a reachable WebView — the JS body receives
Morse's kit as its `morse` parameter (there is no global `morse`). It calls the
backend through `morse.backend("<id>")`; the request is routed through Morse, so
**the page never holds the token and its CSP does not apply**.

```js
// web part js (body of a function receiving `morse`)
const api = morse.backend("send-later");
const r = await api.post("/messages", { conversation, text, sendAt });  // JSON in
if (!r.ok) throw new Error(r.body?.error || r.status);
// r.body is ALREADY parsed for a JSON reply — do NOT JSON.parse it.
// .get(path), .post(path, json), .call(path, init). Binary bodies (ArrayBuffer,
// TypedArray, Blob) cross as raw bytes; a non-JSON/text reply arrives as Uint8Array.
```

**Receiving `ctx.push`** — long-poll the event feed (SSE cannot cross the
bridge; the long-poll is the supported push path):

```js
let since = "latest";
const head = await api.get("/_morse/events?since=latest");
since = head.body.next;
for (;;) {
  const r = await api.get(`/_morse/events?channel=due&since=${since}&wait=25000`);
  if (!r.ok) { await new Promise(s => setTimeout(s, 2000)); continue; }
  since = r.body.next;
  for (const ev of r.body.events) handle(ev.data);
}
```

Pushes are at-least-once: confirm what you acted on (POST a `/sent`), do not rely
on seeing each event once. `since=0` replays everything retained; `since=latest`
returns just the current cursor. Register teardown with `morse.cleanup(fn)` — a
bare timer or loop keeps running after Undo. See `.reference/send-later/client.js`.

## 8. Client part → backend, the native pattern

When the client part is injected into a **native binary** with the native
adapter — the Frida bodies of a `{ kind:"native" }` part's `observe`, `advanced`
or `replace` action, which run *inside the target process* — it reaches the Morse
Backend the same way a web part does, through **`morse.backend("<id>")`**. (A
`call` action has no body of your own, so it has nowhere to call from; use
`observe` or `advanced` when the hook must talk to the backend.) The injected
body receives Morse's kit as a parameter named `morse`, after the ones the action
already has:

- **observe**: `onEnter(args, log, emit, morse)`, `onLeave(retval, log, emit, morse)`
- **advanced**: `script(log, emit, spec, address, morse)` (the body you give)
- **replace**: `body(orig, log, args, morse)`

The call looks exactly like §7:

```js
// inside an observe onEnter / advanced script body (bodies that may do async work)
const api = morse.backend("my-feature");
const r = await api.post("/events", { kind: "opened", at: Date.now() });   // JSON in
if (r.ok) emit({ saved: r.body.id });
// .get(path[, init]), .post(path, body[, init]), .call(path, init). Each resolves
// { ok, status, contentType, body }: a JSON reply's body is ALREADY parsed, a text
// reply a string, anything else a Uint8Array. Binary request bodies (ArrayBuffer,
// a typed array) cross as raw bytes. Receive ctx.push by long-polling
// get("/_morse/events?channel=…&since=<next>&wait=25000"), exactly as §7.
```

**How it is safe — the same guarantees as the web path.** The injected script
never holds the URL or the token and never fetches the backend itself. Each call
sends a message to the **Node host** (the Frida runner), which performs the HTTP
to `127.0.0.1:<port>/f/<id>/<path>` with the bearer token and sends the answer
back. The token and port stay in Node. The host only lets a call reach **the
features a backend part of this mod granted** (`src/mods/apply.js` grants the
native session on apply, mirroring the web grant), and **only paths under
`/f/<id>/`** — the management API (deploy/remove) is unreachable, and `..`,
encoded dots and absolute URLs are refused. **Reverting the mod removes the grant**
(pending calls settle, later calls are refused), and detaching leaves nothing in
the target.

**The one real limit — async only, so no synchronous result in a `replace`.**
A call returns a Promise that resolves after a round-trip to the host, so a body
can only read the answer asynchronously. An `observe` or `advanced` body can
`await` it and act on the result (emit it, schedule follow-up work). A `replace`
body runs on the target's own thread and must return a value synchronously, so it
can *start* a backend call (fire and forget — log telemetry, enqueue work) but
**cannot wait for the answer before it returns** to the native caller. When a
native replacement needs a value computed on the backend, keep that value
server-side (jobs, `ctx.push`, a cached result an `observe`/`advanced` body reads)
rather than blocking the call. Reachable only while a native session is attached,
and only for this mod's own declared features — the same as web.

Still-useful shapes (not limits, just good design):

1. **Keep the loop server-side.** Have the feature do its work with jobs,
   schedules, `ctx.fetch` and `ctx.push`, so the client part calls back as little
   as possible.
2. **Pair with a web part when the app has a reachable renderer.** Either part can
   call the same feature; put the work where it fits.

## 9. A complete worked feature (Send Later)

Study `.reference/send-later/` in full. Shape:

- **Client** (web part): queues a message with `POST /messages`; long-polls
  `/_morse/events?channel=due`; when a message is pushed, sends it through the
  app itself and confirms with `POST /messages/:id/sent`.
- **feature.json**: routes for create/list/update/cancel/markSent/due; jobs
  `deliver` + `sweep`; `schedules: [{ job: "sweep", every: "5m" }]`;
  `database.migrations`; empty permissions (it never contacts the chat service).
- **handler.js**: `create` inserts a row and schedules `deliver` at `sendAt` with
  `key: msg:<id>` (same key = replace, not duplicate). `deliver` marks the row
  `due` and `ctx.push("due", msg)`. `sweep` re-pushes anything due-but-unconfirmed
  and prunes finished rows — written to be safe to run twice.

That is the end-to-end template: client → route → db + job → push → client → confirm.

## 10. Build checklist

1. Design the three pieces; post the plan in a `report` line.
2. Write `<id>/` (feature.json, handler.js, migrations) in your workspace.
3. `backend_deploy_feature({ dir: "<id>" })`; fix any errors it lists.
4. `backend_call` every route — a write, then a read of the stored data; check
   `backend_logs` on failure; read `/_morse/events?since=0` to confirm pushes.
5. Build the client part (§7 web, §8 native) and wire it to the backend.
6. `mod_preview` the client parts **plus** `{ kind:"backend", feature:"<id>" }`
   together — that is the only way the person can keep it.
7. Verify in the running app; never report a change you have not seen work.
8. Declare only the permissions the feature uses; remove any sample data you added.
