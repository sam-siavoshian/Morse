<div align="center">

# Morse: a universal shortcut for your apps

### Add the features your closed-source apps are missing — and host them yourself.

**Press the shortcut over any app, describe a feature, and an agent reverse engineers the app and builds it: the part inside the app, the server behind it, and the data it keeps — all running on your machine.**

**[Website](https://getmorse.vercel.app/) · [Architecture](ARCHITECTURE.md) · [Developer guide](docs/dev/README.md)**

[Quick start](#quick-start) · [How Morse works](#how-morse-works) · [What you can build](#what-you-can-build) · [The Morse Backend](#the-morse-backend) · [Boundaries](#boundaries) · [FAQ](#faq)

</div>

<p align="center">
  <img src="docs/screenshots/v2/overlay-working-light.png" alt="The Morse overlay over Excalidraw, building a feature step by step: reading how the app works, writing the server part, setting up storage, wiring it into the app, checking it" width="900" />
</p>

---

A closed-source app is two things you don't control: the client on your
computer and the vendor's backend. When the feature you need isn't there, you
wait. Morse adds a third thing you do control: the **Morse Backend**, a small
server on your own machine — a workshop where the features you add are built
and self-hosted.

Press the Morse shortcut over **any** app — Spotify, Slack, Teams, Apple Notes,
Photoshop, an app nobody has documented — and describe a feature. An agent
studies how the app works down to the binary with
[REA (Reverse Engineer Anything)](https://github.com/morluto/rea), then builds
the feature in three parts:

1. **In the app:** the part you see and use, added to the running app.
2. **On your Morse Backend:** the server code the feature needs.
3. **In its own storage:** the data the feature keeps, on your machine.

The vendor's backend keeps doing everything it already did; your feature lives
beside it. You save the whole thing as a **mod** you can read, turn off, move
to another machine, and share.

Morse has no cloud and no account. It drives the coding agent you already have
— Claude Code, Codex, or an API key — and everything, the backend included,
runs on your computer.

**Why this version exists:** the previous Morse reached only Chromium and
Electron apps over the browser's debugging protocol, and was good for small
changes — hiding a panel, recolouring a page. It couldn't build a real feature,
because a real feature needs a server and data. This version works on any
binary, and every feature can have a backend.

## Quick start

```bash
npm install -g morse-cli      # or: npm install -g github:sam-siavoshian/RRAA
morse start                   # run the background service
morse install-login-item      # (optional) start it at login
```

Then press the shortcut — **⌥Space** on macOS, **Ctrl+Shift+Space** elsewhere —
over any app and type what you want. From the terminal you can also run a
request directly:

```bash
morse do "add a CSV export for the tracks on this playlist" --app Spotify
morse doctor                  # what works on this machine, and why not
```

Morse needs a coding agent to do the work. Install one and sign in:
[Claude Code](https://claude.com/claude-code) (`claude`) or Codex (`codex`).
`morse doctor` tells you what it found.

## What it looks like

The overlay is Morse's own window, a single card at the foot of whatever app
is in front — here, Excalidraw. These are real captures, in light and dark
(every state is in [`docs/screenshots/v2/`](docs/screenshots/v2/)).

| Describe a feature | Morse builds it, part by part |
| --- | --- |
| ![The Morse bar over Excalidraw, with a feature typed in](docs/screenshots/v2/overlay-bar-typed-light.png) | ![Working: reading the app, writing the server part, setting up storage, wiring it in, checking it](docs/screenshots/v2/overlay-working-light.png) |

| The feature asks for what it needs | It's live — keep it, change it, or undo it |
| --- | --- |
| ![A Morse Backend feature asking for storage, an outbound host and an API key](docs/screenshots/v2/overlay-permission-feature-light.png) | ![The live feature, listing what was added in the app, on the Morse Backend and in storage, with Keep, Change it and Undo](docs/screenshots/v2/overlay-preview-light.png) |

| Your Morse Backend: every feature you host | Your mods in this app |
| --- | --- |
| ![The Morse Backend window: running, with the features it hosts, their state, data kept, hosts and keys](docs/screenshots/v2/window-backend-light.png) | ![This app's mods with on/off switches, share and remove](docs/screenshots/v2/overlay-mods-light.png) |

## How Morse works

```
   shortcut ─► overlay (Morse's own window, over any app)
                 │  what you asked
                 ▼
         Morse service (runs in the background)
                 │
     ┌───────────┼─────────────────────────────┐
     ▼           ▼                              ▼
  understand   change it                   host new features
  the app      through an adapter          on the Morse Backend
  with REA     (web · native · ui)         (a local supplementary server)
```

- **Understand, then change.** REA reads how the app works — its modules,
  messages, functions, symbols — and returns evidence, never changing anything.
  Morse then makes the change through whichever **adapter** fits: the app's web
  layer, the native process, or the accessibility layer with an overlay drawn
  on top.
- **An agent does the work, inside Morse.** Your coding agent runs with exactly
  two sets of tools — REA, and Morse's own — and a briefing that explains the
  app and the goal. It investigates, previews the change live, and you keep it,
  tweak it, or undo it.
- **Live and reversible.** Every change is applied to the running app and can be
  turned off completely. Close the app and nothing is left behind. Morse never
  patches app files or signatures.
- **Mods are yours.** A mod is a small document (what you asked, where it
  applies, and the change). Share links carry it in the URL; no server sees it.

See [ARCHITECTURE.md](ARCHITECTURE.md) for the full design.

## What you can build

Features, not tweaks. Each of these is a **request to try**, not a recorded
result, and each needs all three parts:

| The app | Tell Morse | In the app | On your Morse Backend | Stored |
| --- | --- | --- | --- | --- |
| **Spotify** | "Add synced lyrics to songs that don't have any." | Lyrics under the player, in time with the song | Transcribes the audio you're playing, with timestamps | Lyrics per track, so each song is done once |
| **Slack** | "Let me schedule messages to send later." | A *Send later* option in the composer, and a list of what's queued | A scheduler that wakes at the right time | The queue, which survives a restart |
| **Claude Desktop, ChatGPT** | "Keep a searchable archive of all my conversations." | A search box that finds any past conversation | Indexes each conversation as it happens | The archive, searchable by meaning |
| **Apple Notes** | "Link related notes and show them beside the one I'm reading." | A *Related* panel | Finds related notes by meaning | An index of your notes |
| **Microsoft Teams** | "Give every meeting a summary and a list of action items." | A summary panel after each call | Transcribes and summarises | Summaries and action items you can search |
| **AutoCAD** | "Track every part in my drawings and warn me when stock runs low." | A parts panel beside the drawing | Counts parts across drawings | A parts inventory |

Small changes — hiding something, rearranging a screen — still work, but they
aren't the point.

**Status, honestly:** the parts are built and tested separately: reading apps
with REA, changing running programs, hosting features on the Morse Backend,
and running the agent. A full feature like the ones above hasn't yet been built
end to end by the agent on a real app. That's the next milestone, and
`morse doctor` tells you what works on your machine today.

## The Morse Backend

```
   the app's client  ───────►  the vendor's backend   (untouched; everything it already did)
          │
          └──── your feature ►  your Morse Backend     (on your machine: the features you add)
                                  ├─ feature: synced lyrics   ─ its code, its data
                                  ├─ feature: send later      ─ its code, its data
                                  └─ feature: …
```

You can't change a vendor's backend, and you don't need to. The Morse Backend
is your own small server, on your own machine, where each feature you add gets
its own code, its own storage and its own background jobs, kept apart from the
others. The agent writes a feature, Morse hosts it — in a Docker container when
Docker is available, otherwise as a plain local process — and the part of the
feature inside the app talks to it. It listens only on your machine, behind a
token.

It's how a closed-source app becomes one you self-host features for: they keep
working if the vendor never ships them, and they and their data are yours.

## Boundaries

Morse customizes software **you run on your own machine** — the same space as a
browser extension or a userscript, for accessibility, interoperability and
personalization. It is built to stay there:

- It operates only on your own processes.
- It changes the app you run — **not** a vendor's servers, and not paid access
  into free access.
- It does **not** help with DRM, license, entitlement or subscription checks, or
  anti-cheat / anti-tamper, and it never disables operating-system protections.
  When a protection blocks something, Morse reports it and stops.

See [DISCLAIMER](https://github.com/morluto/rea/blob/main/DISCLAIMER.md)-style
responsible-use guidance in the [developer docs](docs/dev/README.md).

## FAQ

**Do I have to open apps through Morse?** No. Morse runs in the background and
the shortcut works over whatever app is in front of you.

**Does Morse send my app or my data anywhere?** No. REA analyzes locally, the
Morse Backend runs locally, and mods stay on your machine. Your coding agent's
model provider has its own data policy.

**Which agents can it use?** Claude Code, Codex, or an API key. `morse doctor`
shows what's installed and signed in.

**Do I need reverse-engineering tools installed?** For deep native analysis, REA
can use Ghidra, Hopper, IDA or Kuna if you have them; a lot works without any of
them. `morse doctor` lists what's available.

## Documentation

- [ARCHITECTURE.md](ARCHITECTURE.md) — the full v2 design.
- [docs/dev/](docs/dev/README.md) — developer guide.
- [REA](https://github.com/morluto/rea) — the reverse-engineering toolkit Morse
  builds on.

## License

[MIT](LICENSE).
