# Morse Backend

A small local server that hosts the **supplementary features** a mod needs —
the third box in Morse's picture. A normal app is a client plus its vendor's
backend (which Morse never touches). When a feature the user asked for needs
server-side code, that code runs *here*, on a backend Morse spins up on the
user's own machine, and the modded client talks to both.

Motivating example (`examples/lyrics/`): add time-synced lyrics to a song that
has none. The client captures the audio the user is **already playing**, posts
it here, and this backend transcribes it into timestamped lines.

Zero runtime dependencies (`node:http` and friends), so it starts in well under
a second and the Docker image is tiny.

## Running

```sh
# plain process (what the manager does when Docker is absent)
MORSE_BACKEND_TOKEN=$(openssl rand -hex 32) node backend/server.js
# → {"morseBackend":true,"version":"2.0.0","host":"127.0.0.1","port":NNNNN,...}

# Docker (what the manager does when Docker is present)
docker build -t morse-backend:local backend
docker run -d --name morse-backend --read-only --tmpfs /tmp \
  -p 127.0.0.1:8787:8787 -e MORSE_BACKEND_TOKEN=... -v ~/.morse/backend:/data \
  morse-backend:local
```

Normally you don't run it by hand — the manager in `src/backend` does
(`ensureRunning()`), picking Docker or a child process, generating the token,
and waiting for health.

### Environment

| var | default | meaning |
|---|---|---|
| `MORSE_BACKEND_TOKEN` | random | the bearer token every request must present |
| `MORSE_BACKEND_HOST` | `127.0.0.1` | bind host (the container uses `0.0.0.0`, published to loopback) |
| `MORSE_BACKEND_PORT` | `0` | `0` lets the OS pick; the chosen port is printed on stdout |
| `MORSE_BACKEND_FEATURES` | `~/.morse/backend/features` | where feature folders live |
| `MORSE_BACKEND_DATA` | `~/.morse/backend/data` | per-feature kv/blob state |
| `MORSE_OPENAI_API_KEY`, `MORSE_OPENAI_BASE_URL` | – | transcribe via an OpenAI-compatible API |
| `MORSE_TRANSCRIBE_PROVIDER` | `auto` | `auto` \| `openai` \| `whisper` |
| `MORSE_WHISPER_BIN`, `MORSE_WHISPER_MODEL` | – | force a local whisper binary/model |

## HTTP API

All endpoints require `Authorization: Bearer <token>` and a loopback `Host`.

| method · path | does |
|---|---|
| `GET /health` | `{ ok, version, uptimeMs, features:[{id,state}], transcribe }` |
| `GET /features` | every feature with state, routes, permissions, limits, `lastError` |
| `PUT /features/:id` | deploy from a JSON bundle (`?dryRun=1` validates and returns the permission requests only) |
| `DELETE /features/:id` | unload and delete a feature |
| `GET /features/:id/logs` | recent log/stderr lines from the feature |
| `ALL /f/:id/*` | routed to the feature's handler (JSON, binary, SSE/stream) |

## Feature contract

A feature is a folder with a `feature.json` and a handler module.

```jsonc
// feature.json
{
  "id": "lyrics",                 // [a-z0-9][a-z0-9_-]{0,63}; must equal the folder name
  "title": "Synced Lyrics",
  "description": "…",
  "handler": "handler.js",        // relative module path
  "routes": [
    { "method": "POST", "path": "/transcribe", "handler": "transcribe" },
    { "method": "GET",  "path": "/lyrics/:track", "handler": "getLyrics" }
  ],
  "permissions": {
    "hosts": [],                  // outbound hostnames ctx.fetch may reach; [] = none
    "secrets": [],                // secret names ctx.secrets may read
    "capabilities": ["transcribe"]// built-in capabilities granted
  },
  "limits": { "bodyBytes": 26214400, "timeoutMs": 120000, "memoryMb": 256 }
}
```

```js
// handler.js — one export per route (named in feature.json; "default" allowed)
export async function transcribe(req, res, ctx) {
  const audio = req.bytes();                           // Buffer
  const r = await ctx.capabilities.transcribe(audio, { mime: req.headers["content-type"] });
  await ctx.kv.set(`track:${req.query.track}`, r);
  res.json(r);
}
```

**`req`** — `method`, `path`, `params`, `query`, `headers`, `length`,
`bytes()`, `text()`, `json()`, `stream()` (async iterator over the buffered body).

**`res`** — `json(obj,status?,headers?)` · `text()` · `binary(buf,type?)` ·
`empty(status?)` · `sse()` → `{ send(data,{event,id}?), comment(), close() }` ·
`stream(type)` → `{ write(chunk), end() }` · `status(n)`/`header(k,v)` chainable.
Returning a value from a handler also sends it as JSON.

**`ctx`** — `id`, `limits`, `log(...)`, `signal`,
`kv` `{get,set,delete,list}`, `blob` `{put,get,delete,list}` (both scoped to
this feature), `fetch(url,init)` (only hosts in `permissions.hosts`),
`secrets.get(name)` (only names in `permissions.secrets`),
`capabilities.transcribe(audio,opts)` (if granted), and
`jobs` `{start(fn)->id, status(id), list()}` for long work.

### `transcribe`

Returns `{ provider, language?, duration?, text, segments:[{start,end,text,words?}] }`.
The provider is chosen by settings: a local Whisper binary when one is already
installed (whisper.cpp / openai-whisper / faster-whisper — Morse never
auto-downloads a multi-gigabyte model), otherwise any OpenAI-compatible
`/v1/audio/transcriptions` endpoint configured in Morse settings.

## Security note (please read)

Feature code is written by an agent **on the user's behalf** and runs on the
user's own machine. Be honest about what the isolation does and does not buy:

- **Reachability.** The server binds `127.0.0.1` only, demands a per-install
  bearer token, and rejects any request whose `Host`/`Origin` is not loopback.
  A web page in the user's browser cannot read the token and cannot forge a
  loopback `Host`, so it cannot drive the server (DNS-rebinding / CSRF safe).
- **Fault isolation (both modes).** Each feature runs in its own worker thread
  with a memory cap and a per-request timeout. A feature that throws, crashes,
  or loops forever is contained: the parent kills and restarts its worker with
  backoff, disables it after repeated faults (keeping the error for
  `GET /features`), and **never** lets it take down the server or another
  feature.
- **Mediated resources.** `ctx.kv`/`ctx.blob` are scoped per feature; a feature
  cannot name another feature's data. `ctx.fetch`, `ctx.secrets` and
  `ctx.capabilities` are brokered by the trusted parent, which enforces the
  manifest's host allowlist and declared secret names — and holds the secrets,
  so they never sit in a feature's address space until requested.
- **What a worker thread does _not_ guarantee.** A worker thread shares the
  Node process. It is a robust fault boundary, not a hostile-code sandbox:
  worker code can still call Node globals (including raw sockets and the
  filesystem) outside the brokered `ctx`. In **plain-process mode** the only
  thing between a deliberately malicious feature and the user's machine is that
  the agent wrote the feature in the first place.
- **What the container adds.** In **Docker mode** the whole server runs as a
  non-root user with a read-only root filesystem and only `/data` (the feature
  + state volume) and `/tmp` writable, published on loopback only. That bounds
  what *any* feature can touch at the OS level regardless of what its code
  tries. Prefer Docker mode when it is available.

For stronger per-feature isolation (separate OS process, seccomp, network
namespaces) the worker boundary here is the seam to build on; see
`src/supervisor.js`.
