# Models and agents

Morse has no model of its own, and no account or server. It drives a coding
agent you already have. The agent does the work *inside Morse*: it runs with a
briefing and exactly two sets of tools — [REA](https://github.com/morluto/rea)
and Morse's own — and delivers the result as a mod. It has no general shell and
no web access.

## Which agents work

| | What you need | How Morse uses it |
|---|---|---|
| **Claude Code** | The `claude` command, signed in with your Claude plan | Runs Claude Code as the agent, with the Morse briefing and the `rea` and `morse` MCP servers |
| **Codex** | The `codex` command, signed in with your ChatGPT plan | Runs Codex the same way |
| **API key** | `ANTHROPIC_API_KEY` or `OPENAI_API_KEY` | A built-in agent loop that talks to the API directly, used as a fallback when neither CLI is present |

Morse picks one automatically, in this order: Claude Code, Codex, an Anthropic
key, an OpenAI key. You can pin a choice in settings (`agent` and `model`), or
in the desktop app.

## Check what's set up

```bash
morse doctor
```

`morse doctor` reports, for this machine:

- **node** and **system** — your Node version and platform.
- **folder** — `~/.morse`, and whether only you can open it.
- **hotkey** — the shortcut that opens Morse (⌥Space on macOS,
  Ctrl+Shift+Space elsewhere).
- **claude / codex / agent** — which coding agents are installed, and which one
  Morse will use. If none is found and no API key is set, this row fails with
  what to install.
- **rea** — whether REA is ready, or will be provisioned on first use (via
  `npx`).
- **frida** — whether the `frida` Node module is installed (native-app changes
  need it; web and UI changes don't).
- **docker** — whether Docker is present (the Morse Backend runs in a container
  when it is, otherwise as a plain Node process).
- **display / permissions** — on Linux, the X11/Wayland display the overlay
  needs; on macOS, the Accessibility/Automation prompt the first time Morse
  drives an app's UI.

## Reverse-engineering tools

For deep native analysis, REA can use Ghidra, Hopper, IDA or Kuna if you have
them; a lot works without any of them. `morse doctor` lists what's available.

## Where keys live

API keys are read from your environment (`ANTHROPIC_API_KEY`,
`OPENAI_API_KEY`) or from settings in `~/.morse/`, which only you can read. A
key is only ever sent to the service it is for. Your coding agent's model
provider has its own data policy — see [Privacy](privacy.md).
