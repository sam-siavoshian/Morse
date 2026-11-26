# Getting started

## What you need

- A Mac, Windows or Linux computer.
- [Node.js](https://nodejs.org) 22.13 or newer.
- One AI coding tool, installed and signed in:
  - [Claude Code](https://claude.com/claude-code) (uses your Claude plan), or
  - Codex (uses your ChatGPT plan), or
  - an Anthropic or OpenAI API key, set as `ANTHROPIC_API_KEY` or
    `OPENAI_API_KEY`.

Morse has no AI of its own. It uses the tool you already have. If you have
more than one, it picks in this order: Claude Code, Codex, Anthropic key,
OpenAI key. You can choose a different one in Settings.

## 1. Install Morse

```bash
git clone https://github.com/sam-siavoshian/Morse morse
cd morse
npm install
npm link                      # adds the `morse` command
```

## 2. Check your computer

```bash
morse doctor
```

This lists what works and what's missing, with what to do next. The most
important line is **AI tool**: it must show a tick. See
[Troubleshooting](troubleshooting.md#what-morse-doctor-checks) for every line.

## 3. Open Morse

```bash
cd app
npm install
npm start
```

Morse starts and puts an icon in your menu bar or tray. It runs quietly in the
background.

## 4. Build your first feature

1. Open the app you want to change.
2. Press **⌥Space** on macOS, or **Ctrl+Shift+Space** on Windows and Linux.
3. A bar appears at the bottom of the app. Describe the feature you want.
4. Watch Morse work. It may ask you a question or ask before a step.
5. Try the feature. Then choose **Keep**, **Change** or **Undo**.

![The Morse bar over an app](screenshots/v2/overlay-bar-light.png)

A feature you keep is saved. Morse adds it back each time you open that app.

## Or use the terminal

```bash
morse do "add a word count to this note" --app Notes
```

Without `--app`, Morse changes the app in front. `morse apps` lists the apps
it can change.

## Commands

| Command | What it does |
|---|---|
| `morse` | Shows whether Morse is running |
| `morse start` / `morse stop` | Starts or stops Morse in the background |
| `morse do "<what you want>"` | Builds a feature in an app |
| `morse apps` | Lists open apps Morse can change |
| `morse mods` | Lists your saved features ([more](features.md)) |
| `morse backend` | Shows the Morse Backend ([more](morse-backend.md)) |
| `morse doctor` | Checks what works on this computer |
| `morse install-login-item` | Starts Morse when you log in (`--remove` to stop) |

`morse install-login-item` starts Morse in the background. For the shortcut,
open the Morse app too.

## Ideas to try

These are ideas, not finished results.

| App | Ask Morse |
|---|---|
| Spotify | "Add synced lyrics to songs that don't have any." |
| Slack | "Let me schedule a message to send later." |
| Microsoft Teams | "Give every meeting a summary and a list of to-dos." |
| Apple Notes | "Show related notes next to the one I'm reading." |

Apps built like web pages inside (Slack, Discord, VS Code, Spotify) are the
easiest for Morse. Others can work too, but some are protected by your
computer's security. Then Morse tells you and stops.

Something not working? See [Troubleshooting](troubleshooting.md).
