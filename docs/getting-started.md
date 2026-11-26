# Getting started

Your apps shipped the vendor's version. Morse lets you keep your own. It runs
in the background; the shortcut works over whatever app is in front of you.

## 1. Install Morse

Morse is the `morse` command and a background service.

```bash
npm install -g morse-cli      # or: npm install -g github:sam-siavoshian/RRAA
morse start                   # run the background service
morse install-login-item      # (optional) start it at login
```

You need Node 22 or newer.

## 2. Connect an agent

Morse has no model of its own. It drives a coding agent you already have.
Install one and sign in:

- [Claude Code](https://claude.com/claude-code) — the `claude` command, on your
  Claude plan.
- Codex — the `codex` command, on your ChatGPT plan.
- Or an Anthropic or OpenAI API key (`ANTHROPIC_API_KEY` / `OPENAI_API_KEY`).

Check what Morse found:

```bash
morse doctor
```

`morse doctor` lists what works on this machine and why not: the agent it will
use, whether REA is ready, Frida (for native apps), Docker (for the Morse
Backend), the hotkey, and the OS permissions it may need. See
[Models and agents](models.md).

## 3. Make your first change

Press the shortcut over any app:

- **⌥Space** on macOS
- **Ctrl+Shift+Space** elsewhere

The overlay appears over the frontmost app, showing the app's name and what
Morse can do with it. Type or say what you want. Morse opens a session, studies
the app, and the agent gets to work. The change previews live; keep it (it's
saved as a mod), ask for a change, or undo it.

![The Morse overlay over an app](screenshots/v2/overlay-bar-light.png)

You can also run a request from the terminal:

```bash
morse do "add a CSV export for the tracks on this playlist" --app Spotify
morse apps                    # the apps Morse can change right now
```

`morse do` targets the frontmost app, or the one named with `--app` / `--pid`.

## Everyday commands

```bash
morse                         # is Morse running, and how
morse start | stop            # start or stop the background service
morse do "<request>"          # change the frontmost app  [--app name | --pid n]
morse apps                    # apps Morse can change right now
morse mods                    # your mods  [on|off|rm|export|import <id|file>]
morse backend [start|stop]    # the local Morse Backend
morse doctor                  # what works here, and why not
morse install-login-item      # start Morse at login  [--remove]
```

The desktop app gives you the same thing with a tray icon and the overlay,
with no terminal. See [The desktop app](desktop-app.md).

## What you can try

These are **examples**, not recorded claims. What's possible depends on the
app and your platform, and `morse doctor` is honest about it.

| The app | Tell Morse |
|---|---|
| **YouTube** | "Remove Shorts and recommendations. Make the home page subscriptions-only." |
| **Spotify** | "Add a CSV export for the tracks on this playlist: name, artist, album." |
| **Slack** | "Give me a keyboard command palette for the actions on this screen." |
| **A native app** | "Add a button that announces the current item for a screen reader." |

Simple apps (Slack, Discord, VS Code) work through the web adapter. More
complex or native apps are reached through the native (Frida) and
accessibility adapters.

## Boundaries

Morse operates only on your own processes. It changes the app you run, not a
vendor's servers. It does not help with DRM, licensing, entitlement or
anti-cheat checks, and never disables operating-system protections; when a
protection blocks something, Morse reports it and stops.

When something doesn't work, see [Troubleshooting](troubleshooting.md).
