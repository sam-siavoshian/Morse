# Your features

When you press **Keep**, Morse saves the feature. Each time you open that app,
Morse adds the feature back.

You can turn a saved feature off, turn it back on, remove it, or share it.

## In the Morse bar

Press the shortcut over an app and open **Features**. You see the saved
features for that app. Each one has an on/off switch and a menu to copy or
remove it.

![The list of saved features for an app](screenshots/v2/overlay-mods-light.png)

Copying puts the whole feature on your clipboard (not a link). Paste it into
a file and send it.

## In the terminal

The command is `morse mods`.

```bash
morse mods                    # list your saved features, with their ids
morse mods off <id>           # turn one off
morse mods on <id>            # turn it back on
morse mods rm <id>            # remove it
morse mods export <id>        # print it, to share
morse mods import <file>      # add one someone shared with you
```

To share from the terminal:

```bash
morse mods export k3x9qa1b2c > lyrics.morse.json
```

The other person adds it with `morse mods import lyrics.morse.json`. It
arrives turned off. Nothing in it runs until they turn it on with
`morse mods on <id>`.

## Before you add a shared feature

A shared feature contains code that runs inside the app, with the same access
as the app. Morse does not check what that code does. Only add features from
people you trust, or read the file first.

**Not done yet:** sharing doesn't include a feature's Morse server part. A
shared feature that needs the Morse server won't fully work on someone else's
computer yet.

## If a feature breaks an app

If an app crashes twice soon after a saved feature is added, Morse stops
adding that feature. That way one bad feature can't keep an app from opening.
Turn it back on with `morse mods on <id>` once it's fixed.

## Where they're kept

One file per feature, in `~/.morse/mods/` on your computer.
