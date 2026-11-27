# Releasing the Morse app

How to cut a release, where the files go, and what has to be set up once
before the first one. The app updates itself from a folder of files on a plain
HTTPS host you control. Nothing depends on GitHub releases, so the repository
can be private.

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
   versions agree, builds on macOS, Windows and Linux, then uploads to the
   feed and checks the feed answers with the new version. Apps pick it up at
   their next check, within 4 hours.

To build without publishing, run the workflow by hand (Actions → Release →
Run workflow) with **Upload** off. The packages are attached to the run.

The workflow never runs on a pull request.

### By hand, from one computer

```bash
cd app
npm ci
MORSE_UPDATE_URL=https://… FEED_S3_BUCKET=… npm run release     # build for this OS, then upload
MORSE_UPDATE_URL=https://… npm run release -- --no-upload       # build only, into app/dist/release
node scripts/upload-feed.mjs --dry-run                          # what an upload would send
```

A Mac build makes the Mac files, and so on: a full release needs all three.
Upload from one OS at a time is fine. Each OS has its own `latest*.yml`.

## Where the files go

Everything goes in one flat folder. Its address is the feed, `MORSE_UPDATE_URL`:

```
https://<your host>/<folder>/
  latest-mac.yml                       read by Macs
  latest.yml                           read by Windows
  latest-linux.yml                     read by Linux (the AppImage)
  Morse-2.0.1-mac-arm64.zip            what a Mac update downloads (Apple silicon)
  Morse-2.0.1-mac-x64.zip              (Intel)
  Morse-2.0.1-mac-arm64.dmg            first install
  Morse-2.0.1-mac-x64.dmg
  Morse-2.0.1-win-x64.exe              first install and update (NSIS)
  Morse-2.0.1-linux-x86_64.AppImage    first install and update
  *.blockmap                           lets an update download only what changed
```

`app/scripts/upload-feed.mjs` uploads the packages first and the `latest*.yml`
files last, so an app never reads a `latest*.yml` naming a file that isn't
there yet. The `latest*.yml` files go up with `Cache-Control: no-cache`; the
packages, whose names carry the version, can be cached for good. Old versions
can stay: nothing reads them once the `latest*.yml` moves on.

The feed is public and read-only. It needs no key to read, and the app holds
no secret. Anyone with the address can download the installers.

## Set up once

### 1. The feed

Any HTTPS host that serves files works. The upload script talks to anything
with an S3 API:

- **Supabase Storage**: make a **public** bucket, for example `releases`. The
  feed is `https://<project>.supabase.co/storage/v1/object/public/releases/morse`.
  For uploads, turn on the S3 connection (Storage → Settings) and make an S3
  access key. Endpoint: `https://<project>.supabase.co/storage/v1/s3`.
- **Cloudflare R2**: a bucket with a public custom domain (or the r2.dev
  address). The feed is `https://<domain>/morse`. Make an R2 API token with
  write access to that bucket. Endpoint:
  `https://<account id>.r2.cloudflarestorage.com`, region `auto`.
- **Amazon S3** (with CloudFront in front, ideally): the feed is the
  CloudFront address. No endpoint needed; set the region.

The feed must be HTTPS. The build refuses anything else.

### 2. GitHub settings

In the repository: Settings → Secrets and variables → Actions.

| Kind | Name | What |
|---|---|---|
| Variable | `MORSE_UPDATE_URL` | The feed, as above. Built into every package. |
| Variable | `FEED_S3_BUCKET` | The bucket name. |
| Variable | `FEED_S3_PREFIX` | The folder in the bucket (`morse`), or empty. |
| Variable | `FEED_S3_ENDPOINT` | The S3 endpoint, for anything but Amazon S3. |
| Variable | `FEED_S3_REGION` | The region (`auto` for R2; Supabase shows yours). |
| Secret | `FEED_S3_ACCESS_KEY_ID` | Write access to the bucket. |
| Secret | `FEED_S3_SECRET_ACCESS_KEY` | |
| Secret | `MAC_CSC_LINK` | The Developer ID Application certificate, a `.p12` exported from Keychain, base64. |
| Secret | `MAC_CSC_KEY_PASSWORD` | The `.p12`'s password. |
| Secret | `APPLE_ID` | The Apple ID of the developer account, for notarization. |
| Secret | `APPLE_APP_SPECIFIC_PASSWORD` | An app-specific password for that Apple ID (appleid.apple.com). |
| Secret | `APPLE_TEAM_ID` | The 10-character team ID. |
| Secret | `WIN_CSC_LINK` | The Windows code signing certificate, a `.pfx`, base64. |
| Secret | `WIN_CSC_KEY_PASSWORD` | The `.pfx`'s password. |

Make an environment called `release` (Settings → Environments). The upload
job runs in it, so you can add yourself as a required reviewer and approve
each release before it goes out.

Run by hand, the same names are environment variables, with the Mac ones
spelled `CSC_LINK` and `CSC_KEY_PASSWORD` (what electron-builder reads), and
the upload keys as `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` and
`AWS_REGION`. The AWS CLI must be installed.

### 3. Signing

**macOS updates need a signed app.** macOS installs an update only into an
app signed with a Developer ID certificate, and the update must be signed by
the same one. An unsigned Mac build runs (after a right-click → Open), but it
can't update itself. Notarization is also needed, or macOS blocks the app on
first open.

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

### 4. An icon

Put `icon.icns` (macOS), `icon.ico` (Windows) and `icon.png` (1024 by 1024,
Linux) in `app/build/`. Without them the packages carry Electron's icon.

## The pieces

| File | What |
|---|---|
| `app/updater.js` | Checks, downloads, says when ready, installs on quit or restart, never while busy. |
| `app/daemon.js` | Makes sure the running service is this app's version; stops it for an update. |
| `app/main.js` | Wires both into the shell: the tray item, the notification, the Settings row. |
| `src/service/version.js` | The version the service reports, the same as the app's. |
| `app/electron-builder.config.cjs` | The packages and the feed (`publish: generic`). |
| `app/scripts/stage.mjs` | Lays out the package: the shell, `src/`, `backend/`, production dependencies. |
| `app/scripts/upload-feed.mjs` | Uploads a release, `latest*.yml` last. |
| `app/scripts/release.mjs` | `npm run release`: build for this OS, then upload. |
| `.github/workflows/release.yml` | The same, for all three OSes, on a tag. |
| `tests/app/updater.test.js`, `daemon.test.js`, `release.test.js` | The tests for all of the above. |

## Trying it

- `npm run dist` with `MORSE_UPDATE_URL` set builds a package for this OS in
  `app/dist/release/`.
- Point a built app at another feed with `MORSE_UPDATE_URL` when it starts.
  `MORSE_UPDATE_FIRST_CHECK_MS=3000` makes it check 3 seconds after start
  instead of a minute.
- To see a whole update on Linux: build, copy the AppImage to a folder as
  `Morse-2.0.1-linux-x86_64.AppImage`, write a `latest-linux.yml` beside it
  with `version: 2.0.1` and that name, serve the folder, and start the app with
  `MORSE_UPDATE_URL` pointing at it. `MORSE_DEBUG=1` prints what the updater
  does.
