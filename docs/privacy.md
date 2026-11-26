# Privacy

This covers the Morse service, the `morse` command and the desktop app. It is
checked against the code in this repository. If the two ever disagree,
[open an issue](https://github.com/sam-siavoshian/RRAA/issues/new).

## The short version

- There is no Morse account and no Morse server. Morse collects nothing about
  you and sends nothing to the people who make it.
- When you ask for a change, Morse runs **the coding agent you chose** (Claude
  Code, Codex, or an API key) and hands it what it needs to understand the app
  and write the change. That agent is what talks to a model provider.
- REA analyzes the app **locally**. The Morse Backend runs **locally**. Mods
  stay on your machine.
- Nothing else leaves your computer.

## What goes to your agent, and when

Morse sends something only when you make a request. When you do, Morse runs the
agent with:

- what you typed or said;
- a description of the target app — its name, window, platform, and which
  adapters can attach (the `TargetContext`);
- what REA learned about how that app works (its dossier: modules, IPC, symbols,
  function boundaries, runtime observations), built locally from the app on your
  machine;
- what the agent reads through Morse's tools while it works — the app's state
  through an adapter, screenshots it takes, backend logs.

Where that goes depends on the agent you chose:

| You chose | Runs | Under whose terms |
|---|---|---|
| Claude Code | the `claude` program on your computer, to Anthropic | your Claude account |
| Codex | the `codex` program on your computer, to OpenAI | your ChatGPT or OpenAI account |
| Anthropic API key | api.anthropic.com, or the address you set | your Anthropic API account |
| OpenAI API key | api.openai.com, or the address you set | that service |

Claude Code and Codex are separate programs with their own privacy terms.
Morse starts them and hands them the request; it does not see what they log.

The agent runs with exactly two tool servers (REA and Morse's own) and file
tools confined to a per-session workspace under `~/.morse/work/<session>/`. It
has no general shell and no web access.

## REA analyzes locally

[REA](https://github.com/morluto/rea) reads how the app works — statically, and
by observing the running process you own — entirely on your machine. Its
findings (the dossier) are cached under `~/.morse/dossiers/`. REA is read-only:
it never modifies a target.

## The Morse Backend runs locally

When a change needs server-side work, Morse runs a small
[Morse Backend](morse-backend.md) feature on your machine. It listens on
`127.0.0.1` only, with a per-install bearer token, so nothing off your machine
can reach it. A feature can reach only the outbound hosts it declares.

## Transcription

When a feature or the overlay turns speech into text, Morse uses Whisper on
your computer when a local model is present (nothing leaves your computer),
otherwise an API you configured.

## What stays on your computer

- Your mods: `~/.morse/mods/`, one JSON file each.
- REA's dossiers: `~/.morse/dossiers/`.
- The Morse Backend and its features: `~/.morse/backend/`.
- Your settings and any API keys: in `~/.morse/`, which only you can read. A key
  is sent only to the service it is for.

## What mods can do

A mod's web and native parts run with the access the app itself has: they can
see and change what that app can. Your agent writes the mods you make, when you
ask. Before you import a mod from someone else, read its parts — Morse does not
check what a mod's code does over the network. Read the code, or don't import
the mod.

## Things Morse never does

- No analytics, tracking, crash reports or ads.
- No selling or sharing of data. Morse has no data to sell.
- Morse operates only on your own processes, never a vendor's servers.

## Boundaries

Morse does not help with DRM, licensing, entitlement or anti-cheat checks, and
never disables operating-system protections. When a protection blocks something,
Morse reports it and stops.

## Children

Morse is not made for children under 13 and collects nothing from anyone.
