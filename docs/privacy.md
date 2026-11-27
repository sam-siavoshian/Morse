# Privacy

This page is checked against Morse's code. If they ever disagree,
[tell us](https://github.com/sam-siavoshian/Morse/issues/new).

## In short

- A Morse account is optional. It's only for buying credits for Morse's
  models. If you sign in, Morse's account service (hosted on Supabase) keeps
  your email, your credits, and for each request the model used and how much
  of it, never what you asked. Stripe handles paying, and Morse never sees your
  card. Signed out, nothing goes there.
- Morse sends the people who make Morse usage counts and crash reports, never
  what you ask for or what's in your apps. One switch in Settings turns them
  off. No ads.
- Your saved features, their data and the Morse server stay on your computer.
- Something leaves your computer only when you ask for a feature. Then your AI
  coding tool sends it to its AI service.

## What your AI tool gets

When you ask for a feature, Morse gives your AI tool:

- what you typed or said;
- the app's name and window;
- what Morse learned about how the app works (worked out on your computer);
- what the AI tool looks at while it works, such as screenshots of the app.

Your AI tool sends this to its company, under your account with them:

| Your AI tool | Goes to | Their rules apply |
|---|---|---|
| Claude Code | Anthropic | your Claude account |
| Codex | OpenAI | your ChatGPT or OpenAI account |
| Anthropic API key | Anthropic, or the address you set | your Anthropic account |
| OpenAI API key | OpenAI, or the address you set | that service |

Claude Code and Codex are their own programs, with their own privacy rules.

While it works, the AI tool can only use the tools Morse gives it. It can't
run other commands or browse the web. It can only write files in its own
work folder, `~/.morse/work/`.

## Usage and crash reports

Morse sends a few counts to PostHog, a product analytics service, so the
people who make Morse can see what works, what breaks and what Morse's models
cost. It's on by default. **Settings, Share usage and crash reports** turns it
off, and then nothing more is sent.

What goes:

- a random number made when Morse was installed (and your Morse account's id,
  once Morse has accounts);
- the kind of app you used Morse in (a browser, an Electron app, a native
  app), and a scrambled code for the app instead of its name;
- which AI tool and model built the feature, how many tokens and credits it
  used, what it cost, how long it took, and whether you kept it, undid it, or
  it failed (with a one-word reason);
- which setting you changed, and the new value only for the model, the AI
  tool and this switch;
- when Morse crashes: the error, with every file path, your user name, web
  addresses, email addresses and anything that looks like a key taken out;
- your computer's system (macOS, Windows, Linux) and Morse's version.

What never goes: what you typed or said, the app's name, its windows or
anything in them, screenshots, code, your files or their paths, your saved
features or their data, your settings' values (except the three above), and
your API keys. PostHog isn't told where you are. Reports that can't be sent
(when you're offline) are dropped, not kept for later.

The list of what may be sent is in Morse's code, and a test fails if Morse
ever sends anything else ([analytics.md](dev/analytics.md)).

## What stays on your computer

| What | Where |
|---|---|
| Your saved features | `~/.morse/mods/` |
| What Morse learned about each app | `~/.morse/dossiers/` |
| The Morse server and its data | `~/.morse/backend/` |
| Settings and API keys | `~/.morse/`, which only you can open |

An API key is only sent to the service it's for.

## Voice to text

When you speak instead of typing, Morse uses a speech-to-text program on your
computer if you have one (Whisper). Then nothing leaves your computer.
Otherwise it uses the online service you set up. You can turn it off in
Settings.

## The Morse server

Only programs on your computer can reach it, and only with a secret key. A
feature can only connect to the websites it lists. See
[The Morse server](morse-backend.md).

## Features someone shares with you

A feature runs inside the app, with the same access as the app. Morse does
not check what a shared feature's code does. Only add features from people you
trust, or read the file first.

## What Morse never does

- Sell or share your data. It has none to sell.
- Touch the app company's servers.
- Get around copy protection, licence checks, paid features or anti-cheat, or
  turn off your computer's security. If one of those blocks a change, Morse
  tells you and stops.

## Children

Morse isn't made for children under 13. Its usage reports carry nothing
personal about anyone.
