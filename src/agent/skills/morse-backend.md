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
The app's own vendor backend is never touched; the Morse Backend is a separate
little server Morse runs on the person's own machine for the features they add.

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

**You do not start, stop, build, or run the server.** There is no shell and no
`node backend/server.js` for you. Morse's backend manager (`src/backend`) owns
the lifecycle: it calls `ensureRunning()` the first time any feature is
deployed, picks Docker or process mode, mints and 0600-stores the token, waits
for `/health`, and hands your mod's backend part the `{ url, token }`. Deploying
a feature (below) is what brings the server up; you never manage it directly.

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
`capabilities` is `["transcribe"]` or empty.

**Migrations.** Add `migrations/NNN_name.sql`, applied in order, each once,
recorded in `_morse_migrations`. Never edit an applied file (the deploy is
refused) — add a new one.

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
| `ctx.db` | the feature's own SQLite (`node:sqlite` `DatabaseSync`), synchronous: `prepare(sql).run/get/all(...)`, `exec(sql)`. Only with `database` declared |
| `ctx.kv` | `get/set/delete/list(prefix)`; JSON values, 1 MiB each, 64 MiB/feature |
| `ctx.blob` | `put/get/delete/list(prefix)`; Buffers, 64 MiB each |
| `ctx.jobs` | `schedule(job, payload, { at\|delayMs, key, attempts }) -> id`; a `key` replaces that key's pending job. `cancel/get/list` |
| `ctx.push(channel, data)` | deliver an event to the feature's client part → `seq`. Channel `[a-zA-Z0-9_.:-]{1,64}`, 256 KiB/event, newest 1000 kept 7 days |
| `ctx.fetch(url, init)` | only `permissions.hosts`, 64 MiB cap; `{ status, ok, headers, text(), json(), bytes() }` |
| `ctx.secrets.get(name)` | only declared names, from `MORSE_SECRET_<NAME>` |
| `ctx.capabilities.transcribe(audio, { mime, language, prompt })` | only with `"transcribe"`; the person picks the provider |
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

## 8. Client part → backend, the native pattern (current limit)

When the client part is injected into a **native binary** with the native
adapter (Frida `replace`/`call`/`observe` actions, whose bodies run inside the
target process), there is a real gap you must know:

**Morse wires the backend `{ url, token }` into the web adapter only.** On apply,
`src/mods/apply.js` hands the endpoint to `sessions.web.grantBackend(...)`; there
is no native equivalent, and the native adapter's `apply(part)` takes only
`{ target, action }`. **So a native-injected client has no Morse-provided way to
learn the backend URL or token at runtime, and no `morse.backend()` exists inside
a Frida script.** Do not invent one; `morse.backend()` is web-only.

Nearest working patterns today, in order of preference:

1. **Pair a native part with a web part.** If the app has any reachable renderer
   (many "native" apps embed a WebView/CEF view), put the backend I/O in a web
   part that uses `morse.backend(id)` as in §7, and let the native part only
   observe/replace in-process behaviour. The two parts ship in one mod.
2. **Keep the loop server-side.** Have the feature do its work with jobs,
   schedules, `ctx.fetch` and `ctx.push`, so the client part needs to call back
   as little as possible. The native part can still be an `observe`/`replace`
   hook that changes behaviour without talking to the backend.
3. If the feature genuinely needs a native-injected client to call the backend
   and there is no renderer, **say so to the person**: this is a current Morse
   limitation (no native→backend channel), not something to fake. Reading the
   token file and guessing the port from inside a Frida script is not a supported
   or revertible path and is not exposed as an API — do not rely on it.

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
