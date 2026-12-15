<div align="center">

# Morse

### Add the features your apps are missing.

**[Website](https://getmorse.vercel.app/) · [Docs](docs/README.md) · [For developers](docs/dev/README.md)**

</div>

<p align="center">
  <img src="docs/screenshots/v2/overlay-working-light.png" alt="Morse open over Excalidraw, building a feature step by step" width="900" />
</p>

Morse lets you add real features to apps you already use, even apps whose
code isn't public.

1. Press the shortcut over any app.
2. Describe the feature you want.
3. Morse's AI models work out how the app works and build it.
4. Try it. Keep it, change it, or undo it.

Each feature can have three parts:

| Part | What it is | Example: "synced lyrics" in Spotify |
| --- | --- | --- |
| **In the app** | What you see and use | Lyrics under the player |
| **On the Morse server** | A small program on your computer that does the work behind the scenes | Turns the song's audio into timed lyrics |
| **Its data** | What the feature keeps, on your computer | The lyrics for each song, so each one is done once |

It works on apps on Mac, Windows and Linux, not only web-based ones.

## Start

1. Install Morse. On a Mac or Linux, in Terminal:

   ```
   curl -fsSL https://getmorse.vercel.app/install.sh | sh
   ```

   On Windows, in PowerShell:

   ```
   irm https://getmorse.vercel.app/install.ps1 | iex
   ```

   It checks the download, installs Morse and opens it. Morse stays in your
   menu bar or tray, and updates itself. [What the command does](https://getmorse.vercel.app/download).
2. Sign in: Settings, **Account**, your email, then the code Morse sends. A
   new account starts with 250 free credits.
3. Press **⌥Space** (macOS) or **Ctrl+Shift+Space** (Windows, Linux) over any
   app and describe a feature.

Step by step: [Getting started](docs/getting-started.md). Prices:
[Models and credits](docs/models-and-credits.md).

## See it

| Describe it | Try it, then keep it or undo it |
| --- | --- |
| ![The Morse bar over Excalidraw with a feature typed in](docs/screenshots/v2/overlay-bar-typed-light.png) | ![The finished feature with Keep, Change and Undo](docs/screenshots/v2/overlay-preview-light.png) |

## What you can build

These are ideas to try, not finished results.

| App | Ask Morse |
| --- | --- |
| Spotify | "Add synced lyrics to songs that don't have any." |
| Slack | "Let me schedule a message to send later." |
| Microsoft Teams | "Give every meeting a summary and a list of to-dos." |
| Apple Notes | "Show related notes next to the one I'm reading." |

**Not done yet:** Morse has built full features start to finish on a website
in Chromium and on a desktop calculator
([what happened](demo/e2e-real/README.md)). Other apps haven't been tried yet,
and Morse's server isn't online yet.

## Privacy

- Your apps, your saved features, their data and the Morse server stay on your
  computer.
- Your account and credits are kept by Morse's online services. Payments go
  through Stripe.
- When you ask for a feature, your request and what Morse reads from the app go
  to OpenAI, through Morse's server, to build it.
- Morse sends usage counts and crash reports, never what you ask for or what's
  in your apps. One switch in Settings turns them off.

More: [Privacy policy](docs/legal/privacy.md) and [terms of service](docs/legal/terms.md).

## Limits

- Morse only changes apps you run, on your own computer.
- It never touches the app company's servers.
- It won't get around copy protection, licence checks, paid features or
  anti-cheat. If something like that blocks a change, Morse tells you and
  stops.
- It changes the app only while the app is open. It never edits the app's
  files.

## License

Copyright (c) 2026 [COMPANY LEGAL NAME]. All rights reserved. Use of Morse is
governed by the [terms of service](docs/legal/terms.md).
