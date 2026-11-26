# The Morse Backend

Some changes need server-side work. You can't change a vendor's backend — but
Morse can add a **third box**: a small backend it runs locally, beside the
app's client and the vendor's own backend. The vendor's backend stays
untouched and keeps doing everything it already did. New features that need a
server live on the Morse Backend.

For example: *"add synced lyrics to a song that has none."* The client part of
the mod sends the audio you're already playing to a Morse Backend feature,
which transcribes it with timestamps and hands back lines the client displays.

## What it is

- It listens on **`127.0.0.1` only**, with a per-install bearer token. Nothing
  off your machine can reach it.
- It runs as a **Docker container** when Docker is available, otherwise as a
  plain **Node child process** — same code, same API.
- A **feature** is a folder under `~/.morse/backend/features/<id>/`:
  `feature.json` (its id, title, routes, and permissions — the outbound hosts
  it may reach, secrets it needs, resource limits) plus a handler module.
  Features hot-load.
- A feature gets a scoped key-value / blob store and a `fetch` limited to the
  hosts it declared. Built-in capabilities a feature can use include
  `transcribe` (Whisper, local when present), `kv`, `blob` and `jobs`.

The agent writes a feature when a change needs one, and Morse hosts it. You
don't normally run the backend by hand.

## From the terminal

```bash
morse backend            # is the Morse Backend running, and how
morse backend start      # start it
morse backend stop       # stop it
```

`morse doctor` shows whether Docker is present, which decides how the backend
runs.

## Boundaries

The Morse Backend is a supplementary server for features **you** asked for, on
your own machine. It never touches the vendor's backend, and a feature can only
reach the outbound hosts it declares in `feature.json`. See the developer notes
in [backend/README.md](../backend/README.md).
