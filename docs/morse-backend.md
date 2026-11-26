# The Morse Backend

Some features need work done behind the scenes: saving things, doing a job
later, turning speech into text. The app company's own servers won't do that
for you. So Morse runs its own small program on your computer to do it. That
program is the **Morse Backend**.

- It runs only on your computer.
- Each feature gets its own space and its own data, kept apart from the
  others.
- The app keeps working with its own servers as before. Morse never touches
  them.

**Example:** "Add synced lyrics to songs that don't have any." The part in
Spotify sends the song you're playing to the Morse Backend. The Morse Backend
turns it into lyrics with timings and saves them. The part in Spotify shows
them in time with the song.

You don't need to set it up. Morse starts it when a feature needs it.

## See what it's running

Open the Morse window from the menu bar or tray icon. It lists every feature
the Morse Backend runs, which app it's for, whether it's running, and the data
it keeps. You can remove a feature there.

![The Morse Backend in the Morse window](screenshots/v2/window-backend-light.png)

Or use the terminal:

```bash
morse backend                 # is it running?
morse backend start           # start it
morse backend stop            # stop it
```

## Docker

If [Docker](https://www.docker.com) is installed, the Morse Backend runs
inside it, walled off from the rest of your computer. If not, it runs as a
normal program. Both work the same. You can choose in Settings, or turn the
Morse Backend off.

## Safety

- Only programs on your computer can reach it, and only with a secret key
  Morse makes for you.
- A feature can only connect to the websites it lists. Nothing else.
- Its data stays in `~/.morse/backend/` on your computer.

For developers: [backend/README.md](../backend/README.md).
