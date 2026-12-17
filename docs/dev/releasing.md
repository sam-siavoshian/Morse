# Releasing the Morse app

How to cut a release, where the files go, and what has to be set up once
before the first one. Every release is a GitHub release of this repository,
tagged `v<version>`. Apps update from the newest one, and the install commands
on the site (`site/install.sh`, `site/install.ps1`) download from it. So the
repository must stay public: a private one's releases need a sign-in to
download, and both updates and installs would stop working.

## How updates work

- The app checks a minute after it starts, then every 4 hours
  (`app/updater.js`). It reads one small file from the update feed:
  `latest-mac.yml`, `latest.yml` (Windows) or `latest-linux.yml`.
- If that file names a newer version, the app downloads it in the background
  and checks its SHA-512 against the file.
- When the download is done, Morse says so once, in a quiet notification:
  "Morse 2.0.1 is ready". Settings shows **Update ready** and **Restart to
  update**, and the tray menu has **Restart to update to Morse 2.0.1**.
- The update installs when the person quits Morse, or when they choose
  Restart to update.
- On a Mac, Morse installs it itself (`app/mac-updater.js`): it unzips the
  new app, puts it where the running one is, and a helper removes the old
  copy once Morse has quit (and opens the new one for Restart to update).
  Apple's own updater isn't used: it installs only updates signed with the
  same Developer ID, which Morse's builds don't have. The download never gets
  the quarantine flag (only browsers set it), so macOS doesn't ask about the
  new version.
- A Mac signed with Morse's certificate installs only an update signed with
  the same certificate (see Signing below). It checks once the download is in,
  so a wrong one is never offered, and again just before the swap.
- It never restarts in the middle of something. While the bar is open, a
  request is running, a question is waiting or a change isn't kept or undone,
  Restart to update waits ("Waiting to restart…") and goes ahead when Morse is
  done. If Morse quits while a request is running (the `morse` command can run
  one), the update waits for the next quit.
- Offline, the feed down, a bad download: logged, never shown. Settings goes
  back to what it said before.

![Settings with an update ready](../screenshots/v2/window-settings-update-ready-light.png)

### The service is replaced too

The Morse service is a separate process that keeps running when the app
quits. So an update must not leave the old service running against the new
app:

1. Before an update installs, the app asks the service to stop
   (`shutdown` with `ifIdle` and `reason: "update"`). The service refuses
   while a session is working. When it stops, it puts every app back as it
   was, and stops the Morse Backend too, since the backend's server is part of
   that version's files.
2. When the new app starts, it reads the running service's version
   (`status.version`). If it isn't the app's own version (`src/service/version.js`),
   the app waits for that service to finish what it's doing, stops it and
   starts its own (`app/daemon.js`). A service too old to know `shutdown` is
   sent SIGTERM; one that won't stop within 15 seconds is ended.
3. The new service starts the Morse Backend again when a saved feature needs it.

On Windows this matters twice over: the service runs as `Morse.exe` (the app's
own Electron as Node), and the installer can't replace a running `Morse.exe`.

## Cut a release

1. Pick the version, say `2.0.1`. Set it in **both** `app/package.json`
   (`version`) and `src/service/version.js` (`VERSION`). A test fails if they
   differ, and so does the release workflow.
2. Add what changed to `CHANGELOG.md` under the new version.
3. If anything in `app/renderer/` changed, rebuild the pages
   (`cd app && npm run build:ui`) and commit `app/ui/`. The release builds from
   the committed `app/ui/`, so it doesn't need the private design kit.
4. Commit, then tag and push the tag:

   ```bash
   git tag v2.0.1
   git push origin v2.0.1
   ```

5. The **Release** workflow (`.github/workflows/release.yml`) checks the
   versions agree, builds on macOS, Windows and Linux, then publishes the
   GitHub release (`app/scripts/publish-release.mjs`) and checks the feed
   answers with the new version. Apps pick it up at their next check, within
   4 hours; the install commands get it right away.

To build without publishing, run the workflow by hand (Actions → Release →
Run workflow) with **Upload** off. The packages are attached to the run.

The workflow never runs on a pull request.

### By hand, from one computer

```bash
cd app
npm ci
npm run release                       # build for this OS, into app/dist/release
npm run release -- --publish          # build, then publish as the GitHub release v<version>
node scripts/publish-release.mjs --dry-run    # what a publish would send
```

A Mac build makes the Mac files, and so on: a full release needs all three.
Publishing from one computer puts up only that OS's files, so the other OSes
find no update and their install command fails. Use the workflow.

## Where the files go

Everything is in the GitHub release `v<version>`. The feed is the newest
release: `https://github.com/sam-siavoshian/Morse/releases/latest/download`
(set in `app/electron-builder.config.cjs`; `MORSE_UPDATE_URL` points a build
somewhere else).

```
latest-mac.yml                       read by Macs
latest.yml                           read by Windows
latest-linux.yml                     read by Linux (the AppImage)
SHA256SUMS                           what the install scripts check downloads against
Morse-2.0.1-mac-arm64.zip            first install and update on a Mac (Apple silicon)
Morse-2.0.1-mac-x64.zip              (Intel)
Morse-2.0.1-mac-arm64.dmg            for when the app is signed; not linked anywhere now
Morse-2.0.1-mac-x64.dmg
Morse-2.0.1-win-x64.exe              first install and update (NSIS)
Morse-2.0.1-linux-x86_64.AppImage    first install and update
*.blockmap                           lets an update download only what changed
```

`app/scripts/publish-release.mjs` makes the release as a draft, uploads every
file, then publishes it and marks it latest in one step, so an app or an
install never sees a release with files missing. It refuses a release whose
`latest*.yml` names a file that isn't there, or whose files disagree on the
version, and it never replaces the files of a release that's already out.

The release is public and read-only. The app holds no secret. Anyone can
download the installers.

### The install commands

```
curl -fsSL https://trymorse.xyz/install.sh | sh       # Mac and Linux
irm https://trymorse.xyz/install.ps1 | iex            # Windows, in PowerShell
```

The scripts are `site/install.sh` and `site/install.ps1`; the site's build
puts them at its root. Each finds the newest release (`MORSE_VERSION=2.0.1`
picks one), downloads this computer's file, checks it against `SHA256SUMS`,
installs it without asking for an admin password, and opens Morse. A file
downloaded this way isn't marked as coming from the internet, so neither
macOS nor Windows asks for permission to open it, signed or not.

## Set up once

### 1. GitHub settings

Nothing is needed to publish: the workflow's own token makes the release.
The three service variables are required; the signing secrets are optional (Settings → Secrets and variables → Actions):

| Kind | Name | What |
|---|---|---|
| Variable | `MORSE_SUPABASE_URL` | The account service (sign in, credits, plans): Morse's backend on AWS, `PublicUrl` of the `morse-backend` stack ([infra/aws](../../infra/aws/README.md)). Built into every package. Required. |
| Variable | `MORSE_SUPABASE_ANON_KEY` | Its anon key, in Parameter Store at `/morse/backend/secret/anon-key`. Public by design: row-level security decides what each person may read. Required. |
| Variable | `MORSE_CLOUD_URL` | Morse's server for Morse's models (`cloud/`, the `morse-cloud` stack's `MorseCloudUrl`; `infra/aws/deploy.sh cloud`). Required. |
| Secret | `MORSE_MAC_SIGN_P12` | Morse's own Mac certificate, a `.p12`, base64 (see Signing). |
| Secret | `MORSE_MAC_SIGN_PASSWORD` | Its password. |
| Secret | `MAC_CSC_LINK` | The Developer ID Application certificate, a `.p12` exported from Keychain, base64. |
| Secret | `MAC_CSC_KEY_PASSWORD` | The `.p12`'s password. |
| Secret | `APPLE_ID` | The Apple ID of the developer account, for notarization. |
| Secret | `APPLE_APP_SPECIFIC_PASSWORD` | An app-specific password for that Apple ID (appleid.apple.com). |
| Secret | `APPLE_TEAM_ID` | The 10-character team ID. |
| Secret | `WIN_CSC_LINK` | The Windows code signing certificate, a `.pfx`, base64. |
| Secret | `WIN_CSC_KEY_PASSWORD` | The `.pfx`'s password. |

The three service variables go into the package as `config/services.json`
(`app/scripts/stage.mjs`), which the service reads at start
(`src/shared/services.js`); the check job refuses a release without them,
since that package couldn't sign in or run Morse's models. Run by hand, set
the same three names before `npm run dist`. While developing, `SUPABASE_URL`,
`SUPABASE_ANON_KEY` and `MORSE_CLOUD_URL` in the service's environment win
over the file.

The publish job runs in an environment called `release` (Settings →
Environments). Add yourself as a required reviewer there to approve each
release before it goes out.

Run by hand, the same names are environment variables, with the Mac ones
spelled `CSC_LINK` and `CSC_KEY_PASSWORD` (what electron-builder reads).
Publishing needs the GitHub CLI (`gh`), signed in with write access.

### 2. Signing

**macOS: Morse's own certificate.** No Apple account needed. Without any
signature (an "ad-hoc" one, tied to one exact build) each update is a new app
to macOS, so it forgets the permissions people gave Morse (Accessibility,
Screen Recording) and asks again. Signed with the same certificate every
time, every version is the same app to macOS, and the updater only installs
an update signed with that certificate, so a release file swapped by someone
without the key is refused.

Make it once, on a Mac:

```
sh app/scripts/new-mac-certificate.sh ~/morse-signing
base64 -i ~/morse-signing/morse-mac-signing.p12 | gh secret set MORSE_MAC_SIGN_P12
gh secret set MORSE_MAC_SIGN_PASSWORD < ~/morse-signing/morse-mac-signing.password
```

`app/scripts/sign-mac.cjs` signs with it during the build (hardened runtime,
the same entitlements as below), from a keychain it makes and deletes. Keep
the two files in a password manager. **Losing them, or replacing the
certificate, means the Macs already out refuse every later update**: each
person has to run the install command once more to get a Morse signed with
the new one (and then gives the permissions again). The same goes for moving
to a Developer ID later. The certificate is valid for 20 years.

Macs on a build without the certificate (ad-hoc) still take the first
signed release: they have no certificate to ask for.

**macOS: an Apple Developer ID**, instead, adds that the `.dmg` opens without
a right-click → Open. With `CSC_LINK` set, electron-builder signs with it and
Morse's own certificate isn't used.

- Join the Apple Developer Program. Make a **Developer ID Application**
  certificate, export it with its key as a `.p12`, and base64 it:
  `base64 -i cert.p12 | pbcopy`.
- Notarization uses `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD` and
  `APPLE_TEAM_ID`. With all three set, electron-builder notarizes and staples
  the app.
- The app is built with the hardened runtime and the exceptions in
  `app/build/entitlements.mac.plist` (JIT for Electron, library validation
  off for Frida's native module, Apple Events).

**Windows**: without signing, Windows SmartScreen warns on install. Updates
still work (electron-updater checks the SHA-512 from the feed), but once the
app is signed, an update must be signed by the same publisher. A `.pfx`
certificate goes in `WIN_CSC_LINK` / `WIN_CSC_KEY_PASSWORD`. Certificates
issued since 2023 often live on a hardware token or a cloud service (Azure
Trusted Signing, DigiCert KeyLocker); for those, set `win.azureSignOptions` or
`win.signtoolOptions` in `app/electron-builder.config.cjs` instead.

**Linux**: the AppImage isn't signed. Updates are checked against the
SHA-512 in `latest-linux.yml`. Only the AppImage updates itself.

### 3. An icon

Put `icon.icns` (macOS), `icon.ico` (Windows) and `icon.png` (1024 by 1024,
Linux) in `app/build/`. Without them the packages carry Electron's icon.

## The pieces

| File | What |
|---|---|
| `app/updater.js` | Checks, downloads, says when ready, installs on quit or restart, never while busy. |
| `app/mac-updater.js` | The Mac install step: electron-updater's download and check, the signature check, then the app swapped in place. |
| `app/scripts/sign-mac.cjs` | Signs the Mac app with Morse's own certificate (electron-builder's `afterPack`). |
| `app/scripts/new-mac-certificate.sh` | Makes that certificate, once. |
| `app/daemon.js` | Makes sure the running service is this app's version; stops it for an update. |
| `app/main.js` | Wires both into the shell: the tray item, the notification, the Settings row. |
| `src/service/version.js` | The version the service reports, the same as the app's. |
| `app/electron-builder.config.cjs` | The packages and the feed (`publish: generic`, the newest GitHub release). |
| `app/scripts/stage.mjs` | Lays out the package: the shell, `src/`, `backend/`, production dependencies. |
| `app/scripts/publish-release.mjs` | Publishes a release on GitHub: a draft with every file and `SHA256SUMS`, then live. |
| `app/scripts/release.mjs` | `npm run release`: build for this OS, and with `--publish`, publish it. |
| `.github/workflows/release.yml` | Builds all three OSes on a tag and publishes them together. |
| `site/install.sh`, `site/install.ps1` | The install commands: newest release, checked, installed, opened. |
| `tests/app/updater.test.js`, `mac-updater.test.js`, `sign-mac.test.js`, `daemon.test.js`, `release.test.js`, `tests/site/install-script.test.js` | The tests for all of the above. |

## Trying it

- `npm run dist` builds a package for this OS in `app/dist/release/`.
- Point a built app at another feed with `MORSE_UPDATE_URL` when it starts.
  `MORSE_UPDATE_FIRST_CHECK_MS=3000` makes it check 3 seconds after start
  instead of a minute.
- To see a whole update on Linux: build, copy the AppImage to a folder as
  `Morse-2.0.1-linux-x86_64.AppImage`, write a `latest-linux.yml` beside it
  with `version: 2.0.1` and that name, serve the folder, and start the app with
  `MORSE_UPDATE_URL` pointing at it. `MORSE_DEBUG=1` prints what the updater
  does.
- The same on a Mac: build twice (the second time with the version moved up
  in `app/package.json` and `src/service/version.js`), unzip the first into a
  folder, serve the second's zip and `latest-mac.yml`, and start the first
  with `MORSE_HOME=<a new folder>` (so it doesn't meet a Morse already running),
  `MORSE_UPDATE_URL` and `MORSE_UPDATE_FIRST_CHECK_MS=3000`. Quit it once the
  log says the update is downloaded: the folder now holds the new version.
