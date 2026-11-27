# Morse Backend

A small server Morse runs on the user's own machine to host the **new
features** the user adds to apps they don't control. An app is a client plus
its vendor's backend, which Morse never touches and which keeps doing
everything it already did. When a feature needs server-side code, a database,
background work or pushes, that part lives here, and the modded client talks to
both backends.

Each feature is a folder: a `feature.json`, a handler module, and optionally SQL
migrations. Features get their own SQLite database, a key-value store, blobs,
persisted jobs (one-off and recurring), a push channel to their client part,
and, only if declared, outbound hosts, secrets and the `transcribe` capability.

Zero npm dependencies (`node:http`, `node:sqlite`, `node:worker_threads`).
Needs Node ≥ 22.13 (for `node:sqlite` without a flag). Cold start is ~150 ms.

Examples:

- [`examples/send-later/`](examples/send-later/): scheduled send for a chat app.
  The client part queues a message; the feature stores it in its database and
  schedules a job; at the time, it pushes the message back to the client part,
  which sends it through the app itself and confirms. A recurring job re-pushes
  anything unconfirmed. [`client.js`](examples/send-later/client.js) is the
  client half.
- [`examples/lyrics/`](examples/lyrics/): synced lyrics for a song that has
  none. The client part posts the audio the user is already playing, in chunks;
  the feature transcribes exactly those bytes into timed lines.
- [`examples/hello/`](examples/hello/): the smallest feature; a template.

## Running

The manager in `src/backend` starts it (`ensureRunning()`): in Docker when a
daemon answers, else as a child process; `backendMode` in Morse settings
(`auto` · `docker` · `node` · `off`) overrides that. By hand:

```sh
node backend/server.js                      # prints {"morseBackend":true,...,"port":N,"token":"..."}
docker build -t morse-backend backend       # build context is backend/
```

The manager runs the container like this (token and keys go in as `-e NAME`,
values from its environment, never on the command line):

```
docker run -d --name morse-backend-<hash of ~/.morse> --read-only --tmpfs /tmp \
  --cap-drop ALL --security-opt no-new-privileges --memory 2g --pids-limit 256 \
  -p 127.0.0.1:<port>:8787 \
  -v ~/.morse/backend/features:/data/features -v ~/.morse/backend/data:/data/state \
  --user <see below> -e MORSE_BACKEND_TOKEN ... morse-backend:<hash of the source>
```

The image tag is a hash of the server source, so a Morse upgrade builds a new
image instead of running a stale one. Container user: on Linux with a rootful
engine, the host uid:gid (the bind mounts keep host ownership); on rootless
Docker, `0:0` (which is the host user inside the user namespace); on macOS and
Windows (Docker Desktop and similar), the image's unprivileged `node` user, since
the VM's file sharing writes as the host user whatever the container uid is.

### Environment (set by the manager)

| variable | meaning |
|---|---|
| `MORSE_BACKEND_TOKEN` | the bearer token (a random one is made and announced if unset) |
| `MORSE_BACKEND_HOST`, `MORSE_BACKEND_PORT` | bind address; default `127.0.0.1`, `0` (OS picks, announced on stdout) |
| `MORSE_BACKEND_FEATURES` | feature folders (`~/.morse/backend/features`) |
| `MORSE_BACKEND_DATA` | `server.sqlite`, `db/<id>.sqlite`, `blob/<id>/` (`~/.morse/backend/data`) |
| `MORSE_TRANSCRIBE_PROVIDER` | `auto` · `local` · `openai` · `off`, from the `transcription` setting |
| `MORSE_OPENAI_API_KEY` (the manager also accepts `OPENAI_API_KEY`), `MORSE_OPENAI_BASE_URL`, `MORSE_OPENAI_TRANSCRIBE_MODEL` | an OpenAI-compatible transcription API |
| `MORSE_WHISPER_BIN`, `MORSE_WHISPER_MODEL` | a local whisper binary / model (process mode; the image has none) |
| `MORSE_SECRET_<NAME>` | a secret a feature may request as `<name>` (lowercased) |
| `MORSE_SECRETS_JSON` | `{ name: value }`: the secrets the person typed in a feature's permission prompt (the manager keeps them in `~/.morse/backend/secrets.json`, 0600) |

## HTTP API

Every request needs `Authorization: Bearer <token>`, a loopback `Host`, and, if
a browser sends one, a loopback `Origin`.

| method · path | does |
|---|---|
| `GET /health` | `{ ok, version, pid, uptimeMs, features:[{id,state}], transcribe }` |
| `GET /features` | every feature: state, routes, jobs, schedules, permissions, limits, restarts, `lastError` |
| `PUT /features/:id` | deploy `{ files }`; `?dryRun=1` validates only. 200 `{ ok, feature, permissions }` or 422 `{ ok:false, errors, rolledBack? }` |
| `DELETE /features/:id` | unload it and delete its code **and all its data** |
| `GET /features/:id/logs?limit=` | recent log lines `{ t, level, text }` |
| `GET /features/:id/jobs?state=&limit=` | its jobs |
| `GET /f/:id/_morse/events` | the feature's pushes (below) |
| `ANY /f/:id/<path>` | the feature's own routes |

A deploy bundle is `{ "files": { "<relative path>": "<utf-8 text>" | { "base64": "..." } } }`.
It is written to a staging folder, swapped in, and started; if the new version
does not load (syntax error, missing export, failed migration) the previous
version is put back and keeps serving.

## Feature contract

```jsonc
// feature.json
{
  "id": "send-later",            // [a-z0-9][a-z0-9_-]{0,63}; the folder name
  "title": "Send Later",
  "description": "…",
  "handler": "handler.js",       // module path inside the folder
  "routes": [                    // served at /f/<id><path>; ":name" params, trailing "/*"
    { "method": "POST", "path": "/messages", "handler": "create" }
  ],
  "jobs": ["deliver", "sweep"],  // exports that may run as jobs
  "schedules": [{ "job": "sweep", "every": "5m" }],   // recurring; "30s" … "1d", at least 10s
  "database": { "migrations": "migrations" },        // or true for an empty database
  "permissions": {
    "hosts": [],                 // hostnames (optionally :port) ctx.fetch may reach
    "secrets": [],               // names ctx.secrets.get may read
    "capabilities": []           // "transcribe"
  },
  "limits": { "bodyBytes": 65536, "timeoutMs": 10000, "memoryMb": 64 }
}
```

A feature needs at least one route or job. Limits default to 8 MiB / 30 s /
256 MB and are capped at 64 MiB / 5 min / 1024 MB. `timeoutMs` applies to each
request and each job run.

**Migrations.** `<migrations>/*.sql`, applied in file-name order
(`001_init.sql`, `002_….sql`), each once and in its own transaction, recorded in
`_morse_migrations`. A failing migration fails the deploy and changes nothing.
Never edit an applied file (the deploy is refused): add a new one.

### Route handlers: `export async function name(req, res, ctx)`

- **`req`**: `method`, `path` (inside the feature), `params`, `query`,
  `headers` (without the server's `authorization`), `length`, `bytes()`,
  `text()`, `json()`. The body is read in full, up to `limits.bodyBytes`.
- **`res`**: `json(value, status?, headers?)`, `text(…)`, `binary(buf, type?, …)`,
  `empty(status?)`, `status(n)` and `header(k, v)` (chainable);
  `sse()` → `{ send(data, { event, id }?), comment(text), close() }` and
  `stream(type)` → `{ write(chunk), end() }` for a streamed answer to this
  request. Returning a value sends it as JSON; returning nothing sends 204.

### Job handlers: `export async function name(job, ctx)`

`job` is `{ id, job, payload, key, attempt, scheduledAt }`. The return value is
kept as the job's `result`. A throw is retried with backoff (5 s, 10 s, 20 s, …)
until `attempts` run out, then the job is `failed`. Jobs are stored in
`server.sqlite`: they survive restarts, and one that was running when the
server stopped runs again, so make job handlers safe to repeat. Up to 4 jobs of
one feature run at once.

### `ctx`

| | |
|---|---|
| `ctx.db` | the feature's own SQLite database ([`node:sqlite` `DatabaseSync`](https://nodejs.org/api/sqlite.html)): `prepare(sql).run/get/all(...)`, `exec(sql)`. Synchronous. Only with `database` in feature.json |
| `ctx.kv` | `get(k)`, `set(k, jsonValue)`, `delete(k)`, `list(prefix)`. 1 MiB per value, 64 MiB per feature |
| `ctx.blob` | `put(k, bytes)`, `get(k)` → Buffer or null, `delete(k)`, `list(prefix)`. 64 MiB per blob |
| `ctx.jobs` | `schedule(job, payload, { at, delayMs, key, attempts })` → id; `at` is a Date, epoch ms or ISO string; scheduling with a `key` replaces that key's pending job. `cancel(idOrKey)`, `get(idOrKey)`, `list({ state, job })` |
| `ctx.push(channel, data)` | deliver an event to the feature's clients → `seq`. Channel: `[a-zA-Z0-9_.:-]{1,64}`; 256 KiB per event; the newest 1000 per feature are kept for 7 days |
| `ctx.fetch(url, init)` | only `permissions.hosts`, every redirect re-checked; response capped at 64 MiB; `{ status, ok, headers, text(), json(), bytes(), arrayBuffer() }` |
| `ctx.secrets.get(name)` | only names in `permissions.secrets`, values from `MORSE_SECRET_<NAME>` or `MORSE_SECRETS_JSON` |
| `ctx.capabilities.transcribe(audio, { mime, language, prompt })` | only with `"transcribe"`; see below |
| `ctx.log(...)` | a line in `GET /features/:id/logs` (so are `console.*` output) |
| `ctx.signal` | aborted when the client disconnects or the request is cancelled |
| `ctx.id`, `ctx.limits` | |

All of these except `ctx.db` are async.

### Pushes: `GET /f/:id/_morse/events`

The client part receives `ctx.push` events here, in one of two forms:

- **Long-poll JSON** (default): `?since=<seq>&wait=<ms ≤ 30000>&channel=a,b` →
  `{ events: [{ seq, channel, data, at }], next }`. Answers at once if there are
  events after `since`, else when one arrives or `wait` runs out. Pass `next` as
  the following `since`. `since=latest` returns just the current cursor;
  `since=0` replays everything retained. This is plain request/response, so it
  works through the web adapter's `morse.backend(id).get(...)`.
- **SSE**, with `Accept: text/event-stream`: `id: <seq>`, `event: <channel>`,
  `data: <the event as JSON>`, resuming from `Last-Event-ID` or `since`.

Pushes are at-least-once: a client part should confirm what it acted on (as
send-later does) rather than rely on seeing each event exactly once.

### `transcribe`

Returns `{ provider, language?, duration?, text, segments:[{ start, end, text, words?:[{ word, start, end }] }] }`
in seconds. The **user** picks the provider (`transcription` setting); a feature
cannot override it. `local` runs an already-installed `whisper-cli`/`whisper-cpp`
(needs `MORSE_WHISPER_MODEL`, a ggml model; reads 16 kHz WAV unless built with
ffmpeg) or an openai-whisper-compatible CLI (`whisper`, `whisper-ctranslate2`),
one transcription at a time; Morse never downloads a model. `openai` posts to
`<base>/audio/transcriptions` (whisper-1, verbose_json). `auto` uses OpenAI when
a key is set, else local. The Docker image contains no local whisper, so in
Docker mode only `openai` works.

## What the isolation does and does not do (please read)

Feature code is written by an agent on the user's behalf and runs on the user's
machine. This is what it buys, and what it does not:

- **Who can reach it.** Loopback only (127.0.0.1; in Docker, published on the
  host's 127.0.0.1), every request needs the per-install token, `Host` must be a
  loopback name (stops DNS rebinding), a browser `Origin` must be loopback, and
  there are no CORS headers, so a web page cannot read any response. The token
  is a file (`~/.morse/backend/token`, 0600) readable by the user's own
  processes: any program the user runs can use the backend.
- **Faults are contained.** Each feature runs in its own worker thread. A throw
  is a 500. A crash, an unhandled rejection, a hang past `timeoutMs` (the worker
  is terminated) or exceeding `memoryMb` fails that feature's in-flight
  requests, restarts it with backoff, and after 5 faults in a minute disables it
  until it is deployed again. Other features and the server keep running.
  `memoryMb` caps the JavaScript heap only: Buffers, ArrayBuffers and SQLite
  memory are outside it, so in process mode a feature can still exhaust the
  machine's memory; the container's `--memory 2g` bounds the whole server.
- **Mediated resources are scoped.** `ctx.kv`, `ctx.blob`, `ctx.jobs`,
  `ctx.push` and `ctx.db` are per feature; a feature cannot name another's.
  `ctx.fetch`, `ctx.secrets` and `transcribe` are brokered by the parent, which
  enforces the manifest. A feature's `process.env` is empty, and the server's
  token is not forwarded in `req.headers`.
- **It is not a sandbox against hostile code.** A worker thread shares the
  server's process and user. Code that ignores `ctx` can use Node's own `fs`,
  `net`, `child_process`, and can read other features' data files and the
  server's memory (`/proc/self/mem`), so the manifest's hosts and secrets bind
  honest code only. In **process mode** feature code can do anything the user
  can. The protection there is that the agent wrote the feature for this user.
- **What Docker adds.** In Docker mode that same code is confined to the
  container: read-only root filesystem, no capabilities, `no-new-privileges`, a
  process limit, and only `/data/features`, `/data/state` and a `/tmp` tmpfs
  writable. It cannot see the user's files, the token file or settings. It
  **can** still reach the network (the internet, the LAN, and on Docker Desktop
  the host via `host.docker.internal`), and features in the container can read
  each other's data. Prefer Docker mode when it is available.
