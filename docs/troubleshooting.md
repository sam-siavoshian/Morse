# Troubleshooting

First, run:

```bash
morse doctor     # checks what works on this computer
morse apps       # lists open apps Morse can change
```

## What `morse doctor` checks

A ✓ means it works. A ! means something must be fixed. No mark is just
information.

| Line | What it means |
|---|---|
| **Node.js** | Your Node.js version. You need 22.13 or newer. |
| **computer** | Mac, Windows or Linux. |
| **Morse folder** | Where Morse keeps your settings and features (`~/.morse`). Only you should be able to open it. |
| **shortcut** | The keys that open Morse. They work while the Morse app is open. |
| **Claude Code**, **Codex** | Whether each AI tool is installed. |
| **AI tool** | The one Morse will use. If none is found, this line has a !. |
| **app reader** | The part of Morse that works out how an app works. It downloads itself the first time it's needed. |
| **Frida** | Needed only for apps that aren't built like web pages. |
| **Docker** | Optional. With it, the Morse Backend runs walled off from the rest of your computer. |
| **screen** (Linux) | Morse needs your desktop to show its bar. |
| **permissions** (macOS) | macOS asks the first time Morse uses an app's buttons and menus. |

## "Morse didn't start"

Morse couldn't start in the background. The message names a log file. Open it
to see why, or [ask for help](#still-stuck) and include it.

## "Morse is not running"

Start it with `morse start`, or open the Morse app.

## The AI tool line has a !

Morse needs an AI coding tool to build features. Do one of these, then run
`morse doctor` again:

- Install [Claude Code](https://claude.com/claude-code) and sign in.
- Install Codex and sign in.
- Set `ANTHROPIC_API_KEY` or `OPENAI_API_KEY` to your API key.

## The shortcut does nothing

- Is the Morse app open? Look for its icon in your menu bar or tray. The
  shortcut only works while it's open. Open it with `npm start` in the
  `morse/app` folder.
- On Linux, check the **screen** line in `morse doctor`.
- Another app may use the same keys. To change them, set `hotkey` in
  `~/.morse/settings.json` (for example `"Ctrl+Alt+Space"`), then reopen the
  Morse app.

## "No open app called …"

Run `morse apps` to see the exact names of open apps. Use that name with
`--app`, or use `--pid` with the number shown.

`morse apps` also shows how Morse can change each app:

| Word | Meaning |
|---|---|
| web | The app is built like a web page inside. This is the easiest. |
| code | Morse can change the app's own program while it runs (needs Frida). |
| screen | Morse can use the app's buttons and menus, and draw on top of it. |
| screen only | Only the last one. Morse can still help, but can do less. |

## Morse asks before a step

Morse asks first when it needs to close and reopen the app once to reach
it. Allow or deny. If you deny, Morse tries another way or stops.

On macOS, the system may also ask for permission the first time Morse uses an
app's buttons and menus. Allow it in System Settings › Privacy & Security.

In the terminal, `morse do` asks you each time. In a script, add `--yes` to
allow this step.

## Your computer's security blocks a change

Some apps are protected by your computer. Morse won't get around that, and it
won't turn your computer's security off. It tells you what blocked it and
stops. Nothing is changed.

## Still stuck

[Open an issue](https://github.com/sam-siavoshian/Morse/issues/new). Say what
you did, what Morse said, and paste what `morse doctor` printed. Leave out
your API keys.
