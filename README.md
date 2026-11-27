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
3. Your AI coding tool (Claude Code or Codex) works out how the app works and
   builds it.
4. Try it. Keep it, change it, or undo it.

Each feature can have three parts:

| Part | What it is | Example: "synced lyrics" in Spotify |
| --- | --- | --- |
| **In the app** | What you see and use | Lyrics under the player |
| **On the Morse server** | A small program on your computer that does the work behind the scenes | Turns the song's audio into timed lyrics |
| **Its data** | What the feature keeps, on your computer | The lyrics for each song, so each one is done once |

It works on any app on Mac, Windows or Linux, not only web-based ones.
Everything runs on your computer. You don't need a Morse account: one is only
for buying credits for Morse's own models.

## Start

You need [Node.js](https://nodejs.org) 22.13 or newer, and
[Claude Code](https://claude.com/claude-code) or Codex installed and signed in.

```bash
git clone https://github.com/sam-siavoshian/Morse morse
cd morse
npm install
npm link                      # adds the `morse` command
morse doctor                  # checks what works on this computer

cd app
npm install
npm start                     # opens Morse; it stays in your menu bar or tray
```

Then press **⌥Space** (macOS) or **Ctrl+Shift+Space** (Windows, Linux) over any
app and describe a feature.

Prefer the terminal? Ask from there:

```bash
morse do "add a button that copies this playlist as a list" --app Spotify
```

Step by step: [Getting started](docs/getting-started.md).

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
| ChatGPT, Claude | "Keep a searchable archive of all my chats." |

**Not done yet:** the AI tool has built one full feature start to finish: a
searchable archive on a website in Chromium, which came back after Chromium
restarted ([what happened](demo/e2e-real/README.md)). A feature on the browser
itself only partly worked, and none has been tried on other apps yet.
`morse doctor` tells you what works on your computer today.

## Privacy

- Morse sends the people who make Morse usage counts and crash reports, never
  what you ask for or what's in your apps. Turn them off in Settings.
- Your saved features, their data and the Morse server stay on your computer.
- When you ask for a feature, your AI coding tool sends your request and what
  Morse learned about the app to its own AI service (Anthropic or OpenAI),
  under your account with them.

More: [Privacy policy](docs/legal/privacy.md) and [terms of service](docs/legal/terms.md).

## Limits

- Morse only changes apps you run, on your own computer.
- It never touches the app company's servers.
- It won't get around copy protection, licence checks, paid features or
  anti-cheat. If something like that blocks a change, Morse tells you and
  stops.
- It changes the app only while the app is open. It never edits the app's
  files.

## Read more

- [Docs](docs/README.md): using Morse.
- [For developers](docs/dev/README.md): how Morse is built.
- [ARCHITECTURE.md](ARCHITECTURE.md): the full technical design.
- [Models and credits](docs/models-and-credits.md): Morse's models, credits, accounts and paying.

## License

[MIT](LICENSE).
