# Getting started

## What you need

- A Mac, Windows or Linux computer.
- A Morse account. You sign in with your email, and a new account starts with
  free credits. Morse builds features with its own AI models, paid for with
  credits ([Models and credits](models-and-credits.md)).

## 1. Install Morse

On a Mac or Linux, paste this in Terminal:

```
curl -fsSL https://getmorse.vercel.app/install.sh | sh
```

On Windows, paste this in PowerShell:

```
irm https://getmorse.vercel.app/install.ps1 | iex
```

It downloads the newest Morse for your computer, checks it, installs it and
opens it. No admin password, and nothing asks for permission to open it.
Morse puts an icon in your menu bar or tray and runs quietly in the
background. It updates itself.

## 2. Sign in

Open Settings from the icon, choose **Account**, type your email, then the
6-digit code Morse sends you.

## 3. Build your first feature

1. Open the app you want to change.
2. Press **⌥Space** on macOS, or **Ctrl+Shift+Space** on Windows and Linux.
3. A bar appears at the bottom of the app. Describe the feature you want.
4. Watch Morse work. It may ask you a question or ask before a step.
5. Try the feature. Then choose **Keep**, **Change** or **Undo**.

![The Morse bar over an app](screenshots/v2/overlay-bar-light.png)

A feature you keep is saved. Morse adds it back each time you open that app.

## Or use the terminal

Morse also has a `morse` command. `morse doctor` lists what works on this
computer and what to do next ([Troubleshooting](troubleshooting.md#what-morse-doctor-checks)).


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
| `morse backend` | Shows the Morse server ([more](morse-backend.md)) |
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
