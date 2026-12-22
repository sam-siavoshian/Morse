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

It works on every kind of app and binary on your computer: web and Electron
apps (Slack, Discord, VS Code, Spotify), Safari and native network traffic,
native Mach-O/PE/ELF programs, .NET 6–9 (CoreCLR), Java, Qt, Flutter, Apple's
SIP-locked apps (Mail, Notes, Messages, Logic, Final Cut), Canvas/WebGL/WASM
creative tools (Figma, Photoshop, Blender, Ableton, DaVinci), terminals
(`tmux`, `kitty`, `iTerm2`, Ghostty), 3D games, multi-app workflows, and Morse
itself.

## Nothing stops Morse

If one way into an app is closed, Morse moves straight to the next working
layer on your computer:

- **Every app and binary:** Electron, Chromium, CEF, Firefox, Tauri, system
  web views, native Mach-O/PE/ELF binaries, modern .NET 6–9 (`DOTNET_STARTUP_HOOKS`
  CoreCLR agent), Mono/Unity, Java (JVM), Qt, Flutter/Dart, Swift and
  Objective-C — plus live memory value scanning and update-resilient wildcard
  signatures for stripped binaries.
- **60fps GPU screen vision and floating UI:** Live 60fps compositor capture
  (ScreenCaptureKit `SCStream`, DXGI Desktop Duplication / WGC, PipeWire), fast
  native OCR, and pixel/region watchers paired with interactive floating
  HTML/CSS/JS overlays and HUDs over locked apps, creative canvases, and 3D
  games (ban-safe compositor overlays on multiplayer titles; Vulkan/Metal/DXGI
  layers on offline 3D apps).
- **Safari and native network traffic:** Local HTTP/HTTPS TLS proxy with
  per-machine CA, cached per-host leaf certificates, WebSocket frame
  interception, HTML CSS/JS injection without browser extensions, and
  reversible OS proxy control.
- **Sound, voice, MIDI and virtual camera:** Live playback EQ/gain/pitch/mute
  filters, live transcription, real shared-memory virtual microphone for calls
  (Zoom, Discord, Meet), persistent virtual MIDI sources for DAWs, and virtual
  camera output.
- **Terminals and whole-computer control:** Real pseudoterminals with live
  stream rewrites and regex triggers, open-terminal hooks (`tmux`, `kitty`,
  `iTerm2`), OS-wide global shortcuts, clipboard watchers, window tiling, and
  input synthesis.
- **Multi-app orchestration:** Connect two or more apps on your computer with
  `mod.targets` and cross-app event routes — react to what happens in one app
  by acting in another, or build OS-wide features.
- **Full local server and local AI:** Every feature gets its own SQLite
  database, scheduled jobs, real-time two-way WebSockets, declared local CLI
  tools (`ffmpeg`, scripts), local folder read/write, feature-local npm
  packages, warm background helpers, and local AI models (Ollama or local
  OpenAI-compatible servers).

Built-in boundaries: Morse never bypasses macOS SIP, hardware DRM/HDCP, or
multiplayer anti-cheat, and keeps banking, payment, password manager, and
sign-in/auth traffic strict raw pass-through.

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
| **In or over the app** | Live UI, hooks, interactive web overlays, 60fps vision/OCR, local HTTPS/WebSocket rules, audio/mic/MIDI/camera, system shortcuts, or terminal/3D HUDs | Each line in your language, under the original |
| **On the Morse server** | A private local server (`127.0.0.1`) with SQLite, scheduled jobs, real-time WebSockets, local CLI tools (`ffmpeg`, scripts), local folders, packages, background daemons, and local AI (Ollama) | Finds or transcribes lyrics for songs that have none |
| **Its data** | What the feature keeps in its own private store on your computer | Translations, so replays are instant |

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
- Morse sends usage counts, crash reports and recordings of its own windows with the words hidden, never what you ask for or what's
  in your apps. One switch in Settings turns them off.

More: [Privacy policy](docs/legal/privacy.md) and [terms of service](docs/legal/terms.md).

## Help and contact

[Troubleshooting](docs/troubleshooting.md) · support@trymorse.xyz ·
Working on Morse itself? [For developers](docs/dev/README.md).

## License

Morse is open source, under the [GNU Affero General Public License v3.0](LICENSE)
(AGPL-3.0-only). Use it, change it and share it, at work too. If you share a
changed version, or let people use one over a network, you must offer them its
code under the same license.

Parts made by others keep their own licenses. Morse's name and logo aren't
included. Your account, credits and Morse's online services come under the
[terms of service](docs/legal/terms.md). For a commercial license without the
AGPL's conditions, write to support@trymorse.xyz.

Copyright (c) 2026 Morse.
