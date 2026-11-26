# Mods

A **mod** is a change you saved. Morse brings it back every time that app runs
— the service watches your processes, and re-applies a mod's parts when its
target app starts. A mod is a small, readable document: what you asked for,
where it applies, and the change itself.

## What's in a mod

```json
{
  "morse": 2,
  "id": "k3x9qa1b2c",
  "title": "CSV export for a playlist",
  "request": "add a CSV export for the tracks on this playlist",
  "match": { "id": "...", "name": "Spotify", "kind": "electron" },
  "parts": [
    { "kind": "web", "js": "...", "css": "..." }
  ],
  "active": true
}
```

A mod has one or more **parts**, one per adapter the change needed:

- **web** — JS/CSS inside the app's web layer (Electron, CEF, browsers).
- **native** — a Frida hook that observes or replaces a function.
- **ui** — an overlay Morse draws, or UI automation through the accessibility
  tree.
- **backend** — a [Morse Backend](morse-backend.md) feature the client part
  calls.

Apply is transactional per mod: all parts apply, or everything already applied
is reverted. A mod that crashes its target is disabled on the next start (safe
start), so a bad mod can't keep an app from opening.

Mods are stored as one JSON file each under `~/.morse/mods/`.

## The mods panel

In the overlay, open the mods panel to see the mods for the app you're on.
Turn one on or off, or remove it.

![The mods panel in the overlay](screenshots/v2/overlay-mods-light.png)

## From the terminal

```bash
morse mods                    # list your mods
morse mods on <id>            # turn one on
morse mods off <id>           # turn one off
morse mods rm <id>            # remove one
morse mods export <id>        # print the mod as portable JSON
morse mods import <file>      # add a mod from a .morse.json file
```

## Share a mod

`morse mods export <id>` writes the mod in its portable form (a `.morse.json`
document). Send that to anyone with Morse; they add it with
`morse mods import <file>`. The mod carries what it changes and its code —
read it before you import one from someone else. No server sees it.

## Boundaries

A mod's web and native parts run with the access the app itself has. Morse
operates only on your own processes and never patches app files or signatures.
Before you import a mod from someone else, read its parts. See
[Privacy](privacy.md).
