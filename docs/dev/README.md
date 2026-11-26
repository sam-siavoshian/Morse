# For developers

How Morse is built, and how to work on it. For using Morse, see the
[docs](../README.md).

[ARCHITECTURE.md](../../ARCHITECTURE.md) is the technical contract every part
of the code is built against. Read it first. This page is the short, practical
version.

- [Testing](testing.md): how the tests are laid out, and what runs for real.
- [backend/README.md](../../backend/README.md): writing a Morse Backend
  feature.
- [app/README.md](../../app/README.md): the desktop app and its pages.

## Set up

You need Node.js 22.13 or newer (the Morse Backend uses `node:sqlite`). Plain
ES modules, no TypeScript, no build step for `src/`. Heavy dependencies
(`frida`, `rea-agents`, Docker) are optional. Morse checks for them when it
runs and says what's missing.

```bash
git clone https://github.com/sam-siavoshian/Morse morse && cd morse
npm ci
npm link                      # `morse` now runs this checkout
npm test                      # the full test suite
morse doctor                  # what works on this machine

cd app && npm install && npm start    # the desktop app (it starts the service)
```

`npm run morse` runs the CLI from the checkout, `npm start` runs `morse start`,
and `npm run doctor` runs `morse doctor`.

**Known issue:** `npm run desktop` at the root runs `node app/main.js`, which
fails: the desktop app must run under Electron. Use `npm start` in `app/`.

## Where things live

```
src/targets/    find the app in front and work out what it is  → TargetContext
src/rea/        REA client, setup, and the cached dossier
src/adapters/   ways to change a running app: web · native (Frida) · ui
src/mods/       the saved-feature file format, store, apply / revert / safe start
src/agent/      the briefing, the agent runners, the `morse` MCP server
src/backend/    starts, stops and deploys to the Morse Backend
src/service/    the background service: sessions, JSON-RPC API, the `morse` CLI
src/shared/     paths (~/.morse), logging, errors, small helpers
backend/        the Morse Backend server itself, and its Dockerfile
app/            the desktop app (Electron): tray, shortcut, bar and window
tests/          node --test, one folder per src area
```

## How a request works

1. The desktop app catches the shortcut and opens the bar over the app in
   front. The service works out which app it is (`src/targets`).
2. The person describes a feature. The service opens a session.
3. [REA](https://github.com/morluto/rea) studies the app and writes a
   **dossier**: what it is built with, its modules, messages, functions. REA
   only reads. It never changes the app.
4. The service starts the person's coding agent (Claude Code, Codex, or a
   built-in loop for an API key) with a briefing and exactly two MCP servers:
   `rea` and `morse`. Its file tools are limited to
   `~/.morse/work/<session>/`. No shell, no web.
5. The agent changes the app through Morse's **adapters**, and, if the feature
   needs it, deploys a feature to the Morse Backend.
6. It previews the result live. The person keeps it (saved as a mod), asks for
   a change, or undoes it.

The agent is picked in this order unless settings pin one: Claude Code, Codex,
`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`.

## Adapters: how Morse changes an app

| Adapter | How | Works on |
|---|---|---|
| **web** | Runs JS/CSS inside the app's renderer | Electron, CEF, browsers, some Tauri/WebView apps. May need one relaunch, which the person must allow. |
| **native** | Frida hooks that observe or replace functions in memory | Native apps the person owns, when the OS allows attaching |
| **ui** | The OS accessibility tree, plus overlays Morse draws over the window | Everything; the fallback |

Changes are live and in memory only. Morse never patches app files or
signatures.

## Mods: saved features

A mod is one JSON file in `~/.morse/mods/`:

```json
{
  "morse": 2,
  "id": "k3x9qa1b2c",
  "title": "Synced lyrics",
  "request": "add synced lyrics to songs that don't have any",
  "match": { "id": "...", "name": "Spotify", "kind": "electron" },
  "parts": [
    { "kind": "web", "js": "...", "css": "..." },
    { "kind": "backend", "feature": "lyrics" }
  ],
  "active": true
}
```

- One part per adapter used, plus a `backend` part that names a Morse Backend
  feature.
- Applying is all or nothing: if one part fails, the others are reverted.
- The service watches processes and re-applies saved mods when their app
  starts.
- Safe start: after two crashes soon after a mod is applied, that mod is held
  back until the person turns it on again (`src/mods/safe-start.js`).
- `morse mods export` prints a `.morse.json` envelope. It carries the mod's
  parts, but **not** the Morse Backend feature's code, only its id. Sharing a
  feature that needs the Morse Backend doesn't fully work yet.

## The Morse Backend

A small local server for a feature's server-side work.

- Listens on `127.0.0.1` only, behind a per-install bearer token.
- Runs in Docker when Docker is available, otherwise as a Node child process.
  Same code either way. Settings `backendMode`: `auto`, `docker`, `node`,
  `off`.
- A feature is a folder in `~/.morse/backend/features/<id>/`: `feature.json`
  (routes, permissions: outbound hosts, secrets, limits) and a handler module.
  Features hot-load.
- Each feature gets its own SQLite database, key-value store, blobs, jobs, and
  a `fetch` limited to its declared hosts. `transcribe` uses local Whisper when
  present, else an API the person set up.

Details: [backend/README.md](../../backend/README.md).

## What `morse doctor` checks

`src/service/doctor.js` returns rows `{ label, ok, text }`; the CLI prints
plain names for the labels.

| Label | Checks |
|---|---|
| `node`, `system` | Node version, platform |
| `folder` | `~/.morse` exists and isn't readable by others |
| `hotkey` | The effective shortcut (registered by the desktop app) |
| `claude`, `codex`, `agent` | Which agents are on `PATH`; `agent` fails if none and no API key |
| `rea` | REA is ready, or will be fetched with `npx` |
| `frida` | The `frida` Node module resolves |
| `docker` | `docker` is on `PATH` |
| `display` (Linux), `permissions` (macOS, Windows) | A display for the bar; OS permission notes |

## Boundaries

These are enforced in `src/adapters/boundaries.js`. Keep them wherever you
touch an adapter or write a message:

- Only processes owned by the current user.
- Never disable SIP, ask for sudo, or strip or re-sign signatures.
- When an OS protection blocks an adapter, report it and stop.
- No help with DRM, licensing, entitlement, subscription or anti-cheat checks.
- Never touch the app vendor's servers.

## The service API

The CLI and the desktop app are both thin clients of one JSON-RPC API over
`~/.morse/service.sock` (mode 0600; a named pipe on Windows). Logic belongs
behind that API, so the two stay interchangeable. The desktop app owns only the
tray, the shortcut and its windows. Logs go to `~/.morse/logs/service.log`.

## Writing

Words people read follow [How Morse talks](../WRITING.md).
