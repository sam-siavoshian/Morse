# How Morse talks

Every word a person reads in Morse should be simple, clear and friendly. This
guide covers the overlay, settings, the desktop app, the `morse` command line,
the README and the user pages in `docs/`. Code comments and developer docs
(`docs/dev/`) can stay technical, but should still be plain.

The reader is a normal person who uses apps, not someone who builds them.
Assume they have never heard of REA, an adapter, an MCP server or an API.

## Voice

- **Short sentences.** One idea per sentence. If a line needs a comma and an
  "and", it is probably two lines.
- **Everyday words.** "Turn off", not "disable". "Change", not "customize".
- **Say what happens, then what to do next.** "Saved. It comes back next time."
  "Stopped. Nothing was changed."
- **Bold about control. Precise about behavior.** Brand copy can say "hack your
  apps" and "build what they won't ship". Describe a concrete change. No
  invented results, exclamation marks or emoji.
- **Match the surface.** Headlines can carry the bold voice. Setup steps,
  permissions, errors and recovery messages say exactly what happens and what
  to do next — keep those literal.
- **Only claim what's true.** Don't promise an app works until it does.
  `morse doctor` is honest about what this machine can do; the docs should be
  too.
- **Concrete, not vague.** "Remove the recommendation feed" says what changes.
  "Unleash the magic" says nothing.
- **Sentence case** for everything: buttons, headings, menu items, settings.
- **"You" for the person, "Morse" for the product.** Not "we", not "I".

### Words we don't use

| Don't write | Write instead |
|---|---|
| leverage, utilize | use |
| seamless, powerful, robust | (say what actually happens) |
| AI-powered, smart, intelligent | (say what it does; "the agent" or "the model" if you must name it) |
| magic, magical, unlock, supercharge, level up | (describe what you see) |
| revolutionary, next-gen, cutting-edge, game-changer | (nothing) |
| effortless, intuitive, streamline, blazing fast | (say what happens, and how long it takes) |
| simply, just, easily | (cut it) |
| customize, customization | change |
| enable, disable, toggle | turn on, turn off |
| inject, injected | add, run |

### Words people don't know

These never appear in text a person reads in Morse, in the README or in the
user pages in `docs/` (code in backticks is fine):

| Technical word | Say instead |
|---|---|
| CSS, stylesheet | style, how it looks |
| JS, JavaScript, script (as a noun for code) | code |
| selector, DOM, element, node | part of the app, what you pointed at |
| adapter, REA, dossier, MCP, daemon, runtime, provider | Morse, the agent, the model |
| CDP, debugging port | (don't; it's an implementation detail) |
| endpoint, base URL | server address, API key |
| localhost, 127.0.0.1, port | this computer |

"API key" is fine: people paste one, and the provider's site calls it that.
"Code" is fine: Morse shows it, and people can read it.

Developer docs (`docs/dev/`), `morse help`, `morse doctor` output and the code
view may use technical words where the reader chose to look.

## Mod and change

People see both words, and they mean different things:

- A **change** is what you ask for and what you see happen. Until you keep it,
  it's just a change.
- A **mod** is a change you saved. Morse brings it back every time that app
  runs.

Explain "mod" once, in these words or close: **"A mod is a change you saved.
Morse brings it back every time that app runs."**

Write **change** for anything not saved yet; write **mod** only for a saved
one, and whenever the sentence names a place or action that holds saved ones
(the mods panel, export, import, turn on or off).

## Save and Undo

For anything on screen that isn't saved yet:

- **Save** / **Keep** keeps it. It becomes a mod.
- **Undo** takes it off. Nothing is saved.

## Names, one for each thing

Use one name for each thing, everywhere — the overlay, the desktop app, the CLI
and the README.

| Term | What it means |
|---|---|
| **Morse** | The product. Capitalized in sentences. |
| **the shortcut** | The hotkey that opens Morse over any app (⌥Space on macOS, Ctrl+Shift+Space elsewhere). |
| **the overlay** | Morse's own window, drawn over the app you're on, where you type or say a request. |
| **point at** | Choose a part of the app to change. |
| **request** | What you asked for, in words. |
| **the agent** | The coding agent Morse runs to do the work (Claude Code, Codex, or an API key). |
| **the model** | The model behind the agent. Name it only when it matters. |
| **mod** | A change you saved. |
| **the mods panel** | The list of mods for the app you're on. |
| **the Morse Backend** | The small local server a mod can use for server-side work. |

## Error messages

An error says **what went wrong, in plain words**, then **the one thing to
try**, in one or two short sentences.

- Lead with what happened to the person, not with a code. Put codes after, if
  at all: "(error 401)".
- Never blame the person.
- Offer one next step, not a list. If there's nothing to do, say what Morse did
  instead ("Nothing was changed").
- When a protection blocks a change, say so plainly and stop — don't suggest a
  way around it.
