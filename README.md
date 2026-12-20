<div align="center">

# Morse

### Change any app on your computer with AI. Add the features it's missing.

Press a shortcut over any app on Mac, Windows or Linux. Say what you want.
Morse works out how the app works and builds it into your copy.

**[Website](https://trymorse.xyz/) · [Download](https://trymorse.xyz/download) · [Ideas](https://trymorse.xyz/ideas) · [Docs](docs/README.md) · [Pricing](https://trymorse.xyz/pricing)**

</div>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/v2/overlay-working-dark.png">
    <img src="docs/screenshots/v2/overlay-working-light.png" alt="The Morse bar open over Excalidraw, building a feature step by step" width="900">
  </picture>
</p>

## What it does

Morse lets you add real features to the apps you already use, including apps
whose code isn't public.

1. Press the shortcut over any app: **⌥Space** on macOS, **Ctrl+Shift+Space**
   on Windows and Linux.
2. Describe the feature you want, in your own words.
3. Morse's AI models work out how the app works and build it.
4. Try it. Keep it, change it, or undo it. A kept feature comes back each time
   you open the app.

It works on apps built like web pages (Slack, Discord, VS Code, Spotify), on
regular desktop apps, on games, on the apps that come with your computer, and
on Morse itself.

## Install

On a Mac or Linux, in Terminal:

```
curl -fsSL https://trymorse.xyz/install.sh | sh
```

On Windows, in PowerShell:

```
irm https://trymorse.xyz/install.ps1 | iex
```

It checks the download, installs Morse and opens it. No admin password. Morse
stays in your menu bar or tray and updates itself.
[What the command does](https://trymorse.xyz/download).

Then sign in from Settings, **Account**, with your email and the code Morse
sends. A new account starts with 250 free credits. Step by step:
[Getting started](docs/getting-started.md).

## See it

| Describe it | Try it, then keep it or undo it |
| --- | --- |
| ![The Morse bar over Excalidraw with a feature typed in](docs/screenshots/v2/overlay-bar-typed-light.png) | ![The finished feature with Keep, Change and Undo](docs/screenshots/v2/overlay-preview-light.png) |

## What people add

| App | Ask Morse | More |
| --- | --- | --- |
| Spotify | "Translate the lyrics line by line as the song plays." | [Spotify lyrics translation](https://trymorse.xyz/ideas/spotify-lyrics-translation) |
| Zoom | "Translate this call both ways. They hear me in Japanese, in my voice." | [Zoom live translation](https://trymorse.xyz/ideas/zoom-live-translation) |
| Messages | "Show Yuki's texts in English, and send my replies to her in Japanese." | [iMessage auto translate](https://trymorse.xyz/ideas/imessage-auto-translate) |
| Discord | "Translate every message into English as it arrives." | [Discord auto translate](https://trymorse.xyz/ideas/discord-auto-translate) |
| Microsoft Teams | "During calls, show live captions in English." | [Teams live translation](https://trymorse.xyz/ideas/teams-live-translation) |
| WhatsApp | "Let me schedule a message to send later." | [Schedule WhatsApp messages](https://trymorse.xyz/ideas/whatsapp-schedule-message) |
| Discord | "Let me schedule a message to send later in any channel or DM." | [Schedule Discord messages](https://trymorse.xyz/ideas/discord-schedule-message) |
| Spotify | "Add a sleep timer that fades the music out." | [Spotify sleep timer](https://trymorse.xyz/ideas/spotify-sleep-timer) |
| Games | "Give me a cheat window: max HP, 9,999 gold, and let me skip any fight." | [Cheat menus and changes for games](https://trymorse.xyz/ideas/ai-game-mods) |

These are ideas to try, not promises. Apps built like web pages are the
easiest for Morse. Others can work too. More, by kind of app:
[trymorse.xyz/ideas](https://trymorse.xyz/ideas).

## How a feature is built

Each feature can have three parts:

| Part | What it is | Example: translated lyrics in Spotify |
| --- | --- | --- |
| **In the app** | What you see and use | Each line in your language, under the original |
| **On the Morse server** | A small program on your computer that does the work behind the scenes | Finds lyrics for songs that have none |
| **Its data** | What the feature keeps, on your computer | Translations, so replays are instant |

Your saved features are files in `~/.morse/mods/`. Turn them off, remove them
or share them from the bar or with `morse mods` ([Your features](docs/features.md)).

## Questions

**Which apps does it work on?** Any app on your computer: chat, music,
browsers, notes, design tools, code editors, mail, meetings, games, Finder
and File Explorer, and Morse itself
([Changing Morse itself](docs/desktop-app.md#changing-morse-itself)).

**Does the app's maker need to support it?** No. Morse changes your copy of
the app, on your computer. Nobody else sees your changes, and nothing is
added to anyone's server.

**What does it cost?** A new account gets 250 free credits. After that,
plans start at $10 a month, or buy a credit pack once.
[Pricing](https://trymorse.xyz/pricing).

**What if a feature breaks the app?** Undo it. A saved feature that makes an
app crash twice is turned off on its own, so the app always opens.

## Privacy

- Your apps, your saved features, their data and the Morse server stay on your
  computer.
- Your account and credits are kept by Morse's online services. Payments go
  through Stripe.
- When you ask for a feature, your request and what Morse reads from the app go
  to the AI model, through Morse's server, to build it.
- Morse sends usage counts and crash reports, never what you ask for or what's
  in your apps. One switch in Settings turns them off.

More: [Privacy policy](docs/legal/privacy.md) and [terms of service](docs/legal/terms.md).

## Help and contact

[Troubleshooting](docs/troubleshooting.md) · support@trymorse.xyz ·
Working on Morse itself? [For developers](docs/dev/README.md).

## License

Copyright (c) 2026 Morse. All rights reserved. Use of Morse is governed by the
[terms of service](docs/legal/terms.md).
