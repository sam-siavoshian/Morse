# How Morse talks

This is for anyone writing words people read in Morse: the bar over apps, the
Morse window, `morse` command output, the README and the pages in `docs/`.
Developer pages (`docs/dev/`) and code comments can use technical words, but
should still be plain.

Write for someone who uses apps, not someone who builds them.

## Rules

- **Short sentences.** One idea each.
- **Everyday words.** "Turn off", not "disable".
- **Say what happened, then what to do.** "Saved. It comes back each time you
  open the app." "Stopped. Nothing was changed."
- **Only say what's true.** Don't promise something works until it does. Mark
  what isn't done yet.
- **Concrete.** "Add a word count to this note" says what changes. "Unleash
  your apps" says nothing.
- **Sentence case** everywhere: buttons, headings, menus.
- **"You" for the person, "Morse" for the product.** Not "we" or "I".
- **No exclamation marks, no emoji.**
- **Fewer words.** If a sentence still works without a word, cut the word.

## Words to avoid

| Don't write | Write instead |
|---|---|
| leverage, utilize | use |
| seamless, powerful, robust, smart, AI-powered | say what it does |
| magic, unlock, supercharge, effortless | say what you see |
| simply, just, easily | cut it |
| customize, customization | change |
| enable, disable, toggle | turn on, turn off |
| inject, deploy | add, run |
| mod | saved feature (the command is still `morse mods`) |
| agent, coding agent | Morse, Morse's models |
| reverse engineer | work out how the app works |
| overlay | the bar (over your app) |
| hotkey | the shortcut |
| self-host, server, backend (alone) | the Morse server, on your computer |

**One exception, on the website.** People search for "mod", "modify" and
"cheat menu" when they want what Morse does to games and apps. So the games
page (`/ideas/ai-game-mods`) and page titles may use those words. Everywhere
else, including the app and these docs, follow the table.

## Words people don't know

Don't use these where people read. In `docs/dev/` they're fine.

| Technical word | Say instead |
|---|---|
| REA, dossier | what Morse learned about the app |
| adapter, runtime, instrumentation, Frida, CDP | how Morse reaches the app (or leave it out) |
| tools, briefing | what Morse gives its models |
| capabilities, permissions (of a feature) | what the feature can use |
| native, binary, process | the app's own program, the app |
| web layer, Electron, Chromium | built like a web page |
| UI, accessibility tree | the app's buttons and menus |
| CSS, JavaScript, DOM, selector | how it looks, code, part of the app |
| localhost, 127.0.0.1, port, endpoint | this computer |
| container | walled off (with Docker) |
| daemon, service | Morse, in the background |

Names of things people install or use are fine: Docker, Node.js, Frida, OpenAI.

## One name for each thing

| Name | What it is |
|---|---|
| **Morse** | The product. |
| **the shortcut** | ⌥Space on macOS, Ctrl+Shift+Space elsewhere. Opens the bar. |
| **the bar** | What opens over your app, where you describe a feature. |
| **the Morse window** | The window with Welcome, the Morse server and Settings. |
| **the Morse app** | The desktop app: the icon in the menu bar or tray. |
| **Morse's models** | The AI models Morse builds features with (OpenAI's), paid for with credits. |
| **feature** | What you ask for and get. |
| **saved feature** | A feature you kept. Morse adds it back each time you open the app. |
| **the Morse server** | The small program on your computer that runs a feature's behind-the-scenes work and keeps its data. |

## Keep and Undo

For something you're trying that isn't saved yet:

- **Keep** saves it.
- **Undo** takes it away. Nothing is saved.

## Error messages

Say **what went wrong** in plain words, then **the one thing to try**. One or
two short sentences.

- Start with what happened, not a code. Put a code after, if at all:
  "(error 401)".
- Never blame the person.
- Give one next step. If there's nothing to do, say what Morse did instead
  ("Nothing was changed").
- When a protection blocks a change, say so and stop. Don't suggest a way
  around it.
