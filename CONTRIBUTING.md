# Contributing to Morse

Thanks for helping. You can report a bug or send a pull request.

## Report a bug

[Open an issue](https://github.com/sam-siavoshian/Morse/issues/new/choose) and
pick "Something doesn't work". Say what you did, what Morse did, and in which
app. Include the output of `morse --version` and `morse doctor`. Leave out API
keys and anything private. [Troubleshooting](docs/troubleshooting.md) may
already have the answer.

## Work on the code

Start with the [developer guide](docs/dev/README.md) and
[ARCHITECTURE.md](ARCHITECTURE.md). You need Node.js 22.13 or newer, which
runs Morse and its tests, and [Bun](https://bun.sh), which installs the
packages and runs the scripts.

```bash
git clone https://github.com/sam-siavoshian/Morse morse && cd morse
bun install
bun link             # so `morse` runs this checkout
cd app && bun install && bun run build:ui   # the Morse app (needs access to the design system repo)
```

The tests start real Chromium through Playwright. On a machine without a
screen, run them under Xvfb:

```bash
xvfb-run -a bun run test
```

See [Testing](docs/dev/testing.md) for what runs for real and what skips.

Before you open a pull request:

- `bun run test` passes.
- UI changes use only the design system's components and tokens
  (`bun run check:ui` in `app/`), and come with updated screenshots in
  `docs/screenshots/v2/` (`bun run shots` in `app/`).
- Words people read follow [docs/WRITING.md](docs/WRITING.md): short
  sentences, everyday words, one name for each thing.
- A change to what leaves the computer also changes
  [docs/legal/privacy.md](docs/legal/privacy.md).
- Note anything people will notice in [CHANGELOG.md](CHANGELOG.md), under
  "Unreleased".

## Your work and the license

Morse is open source, under the
[GNU Affero General Public License v3.0](LICENSE) (AGPL-3.0-only). Morse may
also sell the code under a commercial license, so a contribution needs one more
permission.

By contributing, you confirm the work is yours to give. You keep the copyright
in it, and you give Morse a permanent, worldwide, free right to use, change,
share, sell and license it, under this license or any other.
