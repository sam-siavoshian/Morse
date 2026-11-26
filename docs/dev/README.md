# Developer guide

How to work on Morse itself. For using Morse, see the [docs](../README.md).

The authoritative description of the design is
[ARCHITECTURE.md](../../ARCHITECTURE.md). Read it first: it is the contract
every part of the codebase is built against. This guide is the practical
companion — where things live, how to run and test them, and the boundaries.

- [Testing](testing.md): the test layout, what runs for real and what skips.

## Set up a checkout

You need Node 22 or newer. Plain ES modules, no TypeScript, no build step for
`src/`. Heavy dependencies (`frida`, `rea-agents`, Docker) are optional and
probed at runtime with a clear diagnostic when absent.

```bash
git clone https://github.com/sam-siavoshian/RRAA morse && cd morse
npm ci
npm link                      # so `morse` runs this checkout
```

Run it:

```bash
npm test                      # the full test suite (node --test)
morse start                   # the background service
morse doctor                  # what works on this machine, and why not
npm run desktop               # the desktop shell (tray, hotkey, overlay)
```

`npm run morse` runs the CLI from the checkout (`node src/service/cli.js`),
`npm start` runs `morse start`, `npm run doctor` runs `morse doctor`.

## Repo layout

```
src/targets/    discovery + classification            → TargetContext
src/rea/        REA client, provisioning, dossier
src/adapters/   web-runtime · native (Frida) · ui (accessibility + overlay parts)
src/mods/       mod format v2, store, apply / revert / safe start
src/agent/      briefing, agent runners, the `morse` MCP server
src/backend/    Morse Backend manager + client (start, stop, deploy feature)
src/service/    the daemon: sessions, JSON-RPC API, CLI (`morse`)
src/shared/     paths (~/.morse), logging, errors, small utilities
backend/        the Morse Backend server itself + Dockerfile
app/            desktop shell (Electron): tray, global hotkey, overlay window
tests/          node --test, one folder per src area
```

See [ARCHITECTURE.md](../../ARCHITECTURE.md) for the contracts each area is
built against — the `TargetContext`, the dossier, the adapter interface, mod
v2, the Morse Backend, the agent layer, and the service API.

## The boundaries

The service, CLI and desktop shell are **thin clients** of one JSON-RPC API
(`src/service`, over `~/.morse/service.sock`, 0600). The shell owns only the
tray, the global hotkey, and the overlay window. Anything with logic belongs
behind the service API, so the CLI and the shell stay interchangeable.

**REA is read-only by design** (`src/rea`): it tells the agent *how an app
works*, with evidence, and never modifies a target. Writing is Morse's job,
through the adapters (`src/adapters`).

The adapter boundaries from v1 are kept and enforced in
`src/adapters/boundaries.js`: Morse operates only on processes owned by the
current user; it never disables SIP, asks for sudo, or strips or re-signs
signatures; when a protection blocks an adapter it reports and stops. Morse
gives no help with DRM, licensing, entitlement or anti-cheat checks. Keep that
line wherever you touch an adapter or write a diagnostic.

## Where REA fits

[REA (Reverse Engineer Anything)](https://github.com/morluto/rea) is a
read-only investigation toolkit for coding agents: it analyzes Electron/JS
bundles, reads native binaries, and drives Ghidra/Hopper/IDA/Frida. Morse
speaks to it over MCP (`ReaClient`, `src/rea/client.js`), builds a cached
dossier per app version (`src/rea/dossier.js`), and hands the agent the `rea`
MCP server directly (`reaMcpConfig()`), so the agent can dig deeper than the
quick dossier pass. REA is provisioned from a local install or `npx` at a
pinned version (`src/rea/provision.js`); `morse doctor` reports its state.

## The agent

Morse does not call a model for a request. It runs the user's coding agent
(Claude Code, Codex, or an API fallback) as a subprocess, with a briefing
(`src/agent/briefing.js`) and exactly two MCP servers — `rea` and `morse`
(`src/agent/mcp-server.js`) — plus file tools confined to a per-session
workspace. The `morse` MCP server is how the agent reaches the adapters, takes
screenshots, deploys a backend feature, and previews/saves a mod. See the Agent
section of [ARCHITECTURE.md](../../ARCHITECTURE.md).

## Writing

Keep every word a person reads plain, concrete and honest. See
[How Morse talks](../WRITING.md).
