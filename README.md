<div align="center">

# Morse: a universal shortcut for your apps

### Press it over any app. Say what you want. Morse changes the app to match.

**Reverse engineer the software you run. Remove what you don't want, add what's missing — client-side, or with a fast local backend Morse runs for you.**

**[Website](https://getmorse.vercel.app/) · [Architecture](ARCHITECTURE.md) · [Developer guide](docs/dev/README.md)**

[Quick start](#quick-start) · [How Morse works](#how-morse-works) · [What you can change](#what-you-can-change) · [The Morse Backend](#the-morse-backend) · [Boundaries](#boundaries) · [FAQ](#faq)

</div>

<p align="center">
  <img src="docs/screenshots/v2/01-bar.png" alt="The Morse bar over an app: the app's name, what Morse can change in it, and a field that says Tell Morse what to change" width="900" />
</p>

---

Your apps shipped the vendor's version. Morse lets you keep your own. Press the
Morse shortcut over **any** app — a website, an Electron app like Slack or
Spotify, or a native app like Notes or Photoshop — say what you want in plain
words, and an agent studies how that app works and changes it to match. Save
your change as a **mod** you can read, turn off, and share.

Morse has no server and no account of its own. It drives the coding agent you
already have — Claude Code, Codex, or an API key — and it runs entirely on your
machine.

**What's new in this version:** Morse is no longer limited to apps it can reach
over the browser's debugging protocol, and you no longer open apps "through"
Morse. It runs quietly in the background; the shortcut works over whatever app
is in front of you. Under the hood it uses
[REA (Reverse Engineer Anything)](https://github.com/morluto/rea) to understand
any app — Electron, native binaries, .NET, and more — and it can stand up a
small local backend so a change can involve server-side work, not just the
screen.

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

The overlay is Morse's own window, drawn over whatever app is in front. These
are real captures of the overlay in each state, taken over a stand-in window.

| Working | Preview ready |
| --- | --- |
| ![Morse working: the step it is on in plain words, elapsed time, and a progress log](docs/screenshots/v2/02-working.png) | ![A live change with Keep, Change it and Undo](docs/screenshots/v2/05-preview.png) |

| A question | A permission | Your mods for this app |
| --- | --- | --- |
| ![Morse asking the person a question with choices](docs/screenshots/v2/03-question.png) | ![Morse asking to reopen the app once, with what will happen](docs/screenshots/v2/04-permission.png) | ![The list of saved mods for this app with toggles](docs/screenshots/v2/07-mods.png) |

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

## What you can change

These are **examples to try**, not recorded claims:

| The app | Tell Morse |
| --- | --- |
| **YouTube** | "Remove Shorts and recommendations. Make the home page subscriptions-only." |
| **Spotify** | "Add a CSV export for the tracks on this playlist: name, artist, album." |
| **Slack** | "Give me a keyboard command palette for the actions on this screen." |
| **A native app** | "Add a button that announces the current item for a screen reader." |
| **An article behind an overlay** | "Remove the overlay and let me scroll." The article must already be loaded. |

Simple apps (Slack, Discord, VS Code) work out of the box. More complex ones —
Claude Desktop, ChatGPT Desktop, Microsoft Teams, Photoshop — are reached
through the native and accessibility adapters; what's possible depends on the
app and your platform, and `morse doctor` is honest about it.

## The Morse Backend

Some features need server-side work. You can't change a vendor's backend — but
Morse can add a **third box**: a small backend it runs locally, beside the app's
client and the vendor's own backend (which stays untouched and keeps doing
everything it already did). New features that need a server live there.

For example: *"add synced lyrics to a song that has none."* The client part of
the mod sends the audio you're already playing to a Morse Backend feature, which
transcribes it with timestamps and hands back lines the client displays. The
agent writes that feature and Morse hosts it — as a Docker container when Docker
is available, otherwise a plain local process. It listens only on your machine.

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
