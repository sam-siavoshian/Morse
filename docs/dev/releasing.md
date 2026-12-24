# Releasing the Morse app

How to cut a release, what goes in it, and what has to be set up once before
the first one. Every release is a GitHub release of this repository, tagged
`v<version>`. Apps update from the newest one, and the install commands on
the site (`site/install.sh`, `site/install.ps1`) download from it. So the
repository must stay public: a private one's releases need a sign-in to
download, and both updates and installs would stop working.

## What a person downloads

The app is a small native program (the host, `app/host/`, built with Tauri)
plus Morse's JavaScript (the stage). It doesn't carry Node.js, Frida or
REA's tools:

- **Node.js** is downloaded the first time Morse opens, from nodejs.org, and
  checked against the SHA-256 the host carries (`app/host/runtime.json`).
  `docs/dev/native-host.md` has the details.
- **Frida** is downloaded the first time a feature changes an app's own
  program (not a web page). It goes in `~/.morse/modules/frida`, installed by
  that Node's npm from a lock file with every package's hash
  (`app/ondemand/frida/`), and its native part is checked against a SHA-256
  too (`binding.json`). About 50 MB, once. That folder is the person's, so
  anything running as them can change it: before every load, each file in it
  is checked against `files.json` (the SHA-256 of every file an install
  holds, shipped inside the app), and Frida is loaded from a private copy of
  the checked files, never from the folder. A changed file isn't loaded, and
  Frida is downloaded again. `src/adapters/native/frida.js` has the details.
- **REA's tools** run through that Node's `npx`, at one pinned version
  (`src/rea/provision.js`), only when a feature needs them.

So the Mac zip, the Mac dmg and the Windows installer each stay under
10,000,000 bytes. `app/scripts/size-budget.mjs` checks every build and the
release fails if one is over. The Linux AppImage carries its own libraries and
has no cap.

## How updates work

- The app checks a minute after it starts, then every 4 hours
  (`app/updater.js`). It reads `latest.json` from the newest release.
- If it names a newer version, the app downloads this computer's package in
  the background. The host checks its signature against the public key it
  carries (`plugins.updater.pubkey` in `app/host/tauri.conf.json`). A package
  that isn't signed with Morse's update key, or is signed for another
  version, is refused.
- When the download is done, Morse says so once, in a quiet notification:
  "Morse 2.0.8 is ready". Settings shows **Update ready** and **Restart to
  update**, and the tray menu has **Restart to update to Morse 2.0.8**.
- The update installs when the person quits Morse, or when they choose
  Restart to update. On a Mac the new `Morse.app` replaces the old one; on
  Windows the new installer runs quietly; on Linux the AppImage is replaced.
- On a Mac signed with Morse's certificate, every version is the same app to
  macOS, so it keeps the permissions people gave Morse (see Signing).
- It never restarts in the middle of something. While the bar is open, a
  request is running, a question is waiting or a change isn't kept or undone,
  Restart to update waits ("Waiting to restart…") and goes ahead when Morse is
  done. If Morse quits while a request is running (the `morse` command can run
  one), the update waits for the next quit.
- Offline, the feed down, a bad download: logged, never shown. Settings goes
  back to what it said before.

![Settings with an update ready](../screenshots/v2/window-settings-update-ready-light.png)

### Moving people from the Electron Morse (2.0.8 and earlier)

Those apps update with their own code, which can't change any more. So every
release also publishes the three files they read, `latest-mac.yml`,
`latest.yml` and `latest-linux.yml`, pointing at the new packages:

- **Mac**: they download `Morse-<version>-mac-<arm64|x64>.zip`, check it is
  signed with Morse's certificate, and swap it in. The host's app is signed
  the same way, so they accept it. `tests/app/migration.test.js` checks this
  against a frozen copy of their updater.
- **Windows**: they run the new installer with `--updated /S`, and add
  `--force-run` for Restart to update. The installer's hook
  (`app/host/windows/hooks.nsh`) runs the old Electron uninstaller from
  `%LOCALAPPDATA%\Programs\morse` first (quietly, keeping the person's data),
  then installs Morse in `%LOCALAPPDATA%\Morse`, and opens it when
  `--force-run` is there.
- **Linux**: they swap in the new AppImage and run it once with
  `APPIMAGE_EXIT_AFTER_INSTALL=true`, so the host quits at once when it sees
  that.

After that, the apps read `latest.json` like any other.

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

## Cut a release

1. Pick the version, say `2.0.8`. Set it in **both** `app/package.json`
   (`version`) and `src/service/version.js` (`VERSION`). A test fails if they
   differ, and so does the release workflow. The host reads its version from
   `app/package.json`.
2. Add what changed to `CHANGELOG.md` under the new version.
3. If anything in `app/renderer/` changed, rebuild the pages
   (`cd app && bun run build:ui`) and commit `app/ui/`. The release builds from
   the committed `app/ui/`, so it doesn't need the private design kit.
4. Commit, then tag and push the tag:

   ```bash
   git tag v2.0.8
   git push origin v2.0.8
   ```

5. The **Release** workflow (`.github/workflows/release.yml`) checks the
   versions agree and that the tag names the commit being built, builds on
   macOS, Windows and Linux, signs (see below), then publishes the GitHub
   release (`app/scripts/publish-release.mjs`) and checks that `latest.json`
   and the three `.yml` files answer with the new version. Apps pick it up at
   their next check, within 4 hours; the install commands get it right away.

### Get it ready first, publish on a yes

Building and signing take about 7 minutes, and longer when GitHub has no
Mac free. Publishing is one short job at the end. So push the tag as soon as the
version is final, and let the slow part run while the release is still being
tried:

```bash
git push origin v2.0.8
cd app
bun run release:follow v2.0.8 --sign       # builds and signs, then stops: "ready"
bun run release:follow v2.0.8 --publish    # the yes: publishes, ends when it's out
```

No app updates and no install command changes before the second command: the
release doesn't exist until the `publish` job runs. The signed packages are
attached to the run (`final-2.0.8-macOS` and so on), so what is tried is what
goes out. They aren't secret: anyone signed in to GitHub can download a public
repository's run files.

If the try finds a fault, don't publish. End `release:follow` if it still runs,
then cancel the run (`gh run cancel <id>`), wait until it has ended, and delete
it (`gh run delete <id>`; GitHub refuses that while it's open). Then its signed
packages are gone and nobody can publish it later. Cut the next version. `publish-release.mjs` also refuses a version that isn't newer than the
latest release.

`app/scripts/release-follow.mjs` also gets the run a Mac quickly. GitHub gives a
waiting job a machine in its first seconds, or looks again only after 5 and 10
minutes, and gives up at 15. So when all that's open waits for a machine for
50 seconds, it asks again. It never cancels a job that is running, never
starts a job again that really failed, leaves a release a person cancelled
cancelled, and without `--sign` or `--publish` it
approves nothing.

To build without publishing, run the workflow by hand (Actions → Release →
Run workflow) on any branch, with **Upload** off. The packages are attached to
the run, not signed (the Mac app ad-hoc signed).

To publish by hand (say, after a failed run), run it on the tag `v<version>`
with **Upload** on. Publishing happens only for a run on the tag
`v<version>` whose commit is the one the run built: the `check` job stops a
run on a branch, on another version's tag, or on a tag that points
elsewhere, and the publish job checks the tag once more before it publishes
(and so does `publish-release.mjs`, against GitHub's tag).

The workflow never runs on a pull request.

### Who holds which secret

A build runs other people's code: every crate's `build.rs` and proc-macro,
the Tauri CLI, bun, the npm packages the stage bundles, the stage's tests. So
the jobs are split, and each signing secret reaches one job, on a fresh
machine that runs only the signing tools, and only in a run that publishes:

| Job | Holds | Runs |
|---|---|---|
| `check` | nothing | git, node |
| `build` (each OS) | nothing | the whole build: stage, cargo, the Tauri CLI, bun |
| `mac` | `MORSE_MAC_SIGN_*`, `MAC_CSC_*`, `APPLE_*` | `release.mjs package-mac`: codesign, security, xcrun, ditto, tar, hdiutil. Nothing installed. |
| `windows` | `WIN_CSC_*` | `release.mjs sign-windows`: PowerShell's certificate import, signtool. Nothing installed. |
| `sign` | `TAURI_SIGNING_PRIVATE_KEY(_PASSWORD)` | `bun install --frozen-lockfile --ignore-scripts` in `app/` (its lock holds only the Tauri CLI), then the CLI's signer |
| `publish` | the workflow's token, with write access | `publish-release.mjs` (Node's own modules only) and `gh` |

`mac`, `windows`, `sign` and `publish` run in the `release` environment.
Every action is pinned to a commit, its tag in a comment; checkouts don't
leave the token on disk; and a release build uses no cache another run could
have written. Each `bun install` (and the stage's) gets an empty cache of
its own: bun takes a package already in its cache without checking it
against the lock.

`release.mjs` also hands every program a build starts an environment
without any secret (`buildEnv`), and the Tauri signer one with the update key
and nothing else secret (`signerEnv`). That matters when you build by hand
with the secrets set: still, a build dependency could read them from
`release.mjs`'s own process, so by hand prefer the steps below in separate
shells, with each secret set only for its step.

On Windows only the installer is signed: the `Morse.exe` inside it is packed
by the build, which never has the certificate. Windows checks the signature
of what was downloaded (the installer); the installed `Morse.exe` isn't
marked as downloaded, so it opens without a prompt either way.

### What a build does

`app/scripts/release.mjs`, in steps (the workflow runs each on its own
machine; `bun run release` runs them all, on the OS it builds for):

1. **`build`**, no secret:
   1. **Stages** the JavaScript (`app/scripts/stage.mjs`) into `app/dist/stage`:
      the shell, `src/`, `backend/`, the built pages, the pins in
      `app/ondemand/`, and the production dependencies (`bun install
      --frozen-lockfile --production` from `bun.lock`), bundled into a few
      files with `bun build` (licences in `THIRD_PARTY_LICENSES.txt`). It
      refuses Electron, Frida and rea-agents. On a Mac it builds the audio
      helper too.
   2. **Checks the stage**: the agent and telemetry tests run against a copy
      of it, so a bundled dependency that broke fails the build.
   3. **Builds the host** with the Tauri CLI pinned in `app/bun.lock`,
      with the stage as its resources (`app/host/tauri.bundle.json`). Mac: each
      `Morse.app` (Apple silicon and Intel) goes in a tar,
      `Morse-<version>-mac-<arch>.app.tar`, to be signed. Windows: the
      installer, not signed yet. Linux: the AppImage and `latest-linux.yml`.
2. **`package-mac`**: signs each `Morse.app` (`app/scripts/sign-mac.cjs`),
   notarizes it with a Developer ID, then makes the zip, the dmg and the
   update archive (`.app.tar.gz`) from the signed app, and `latest-mac.yml`.
3. **`sign-windows`**: signs the installer when `WIN_CSC_LINK` is set, then
   writes `latest.yml` from its final bytes.
4. **`sign-updates`**: signs each update package for the host's updater
   (`Morse-…-mac-*.app.tar.gz`, `Morse-…-win-x64.exe`,
   `Morse-…-linux-x86_64.AppImage`): a `.sig` beside each, bound to the
   version.

Every step that makes a package **checks the size budget**, and fails if a
Mac or Windows package is 10,000,000 bytes or more.

### By hand, from one computer

```bash
cd app
BUN_INSTALL_CACHE_DIR=$(mktemp -d) bun install --frozen-lockfile   # the Tauri CLI, from an empty cache
bun run release                       # build for this OS, into app/dist/release
bun run release --arch arm64          # Mac: only Apple silicon
bun run release --publish             # build, then publish as the GitHub release v<version>
node scripts/publish-release.mjs --dry-run    # what a publish would send

# Or step by step, each secret only where it's used:
bun run release build                                     # no secret set
MORSE_MAC_SIGN_P12=… MORSE_MAC_SIGN_PASSWORD=… node scripts/release.mjs package-mac
TAURI_SIGNING_PRIVATE_KEY=… TAURI_SIGNING_PRIVATE_KEY_PASSWORD=… node scripts/release.mjs sign-updates
```

It needs Rust (`rustup`, with both Mac targets on a Mac:
`rustup target add aarch64-apple-darwin x86_64-apple-darwin`) and Bun (for
`bun build`). On Linux, the libraries in the workflow's "Linux build
libraries" step.

A Mac build makes the Mac files, and so on: a full release needs all three.
Publishing from one computer puts up only that OS's files, so the other OSes
find no update and their install command fails. Use the workflow.

## Where the files go

Everything is in the GitHub release `v<version>`. The feed is the newest
release: `https://github.com/sam-siavoshian/Morse/releases/latest/download`.

```
latest.json                               read by Morse 2.0.9 and later, every OS
latest-mac.yml, latest.yml, latest-linux.yml   read by the Electron builds, once
SHA256SUMS                                what the install scripts check downloads against
Morse-2.0.8-mac-arm64.zip                 first install on a Mac (Apple silicon), and the Electron Macs' update
Morse-2.0.8-mac-x64.zip                   (Intel)
Morse-2.0.8-mac-arm64.dmg                 to drag into Applications
Morse-2.0.8-mac-x64.dmg
Morse-2.0.8-mac-arm64.app.tar.gz(.sig)    the host's Mac update, and its signature
Morse-2.0.8-mac-x64.app.tar.gz(.sig)
Morse-2.0.8-win-x64.exe(.sig)             first install and every update (NSIS)
Morse-2.0.8-linux-x86_64.AppImage(.sig)   first install and every update
```

`app/scripts/publish-release.mjs`:

- refuses a release whose `.yml` files name a file that isn't there, whose
  files disagree on the version, or with an update package that has no `.sig`;
- checks every `.sig` the way the host will (Morse's public key, these exact
  bytes, this version) and stops if one fails, so a release signed with the
  wrong key never goes out;
- writes `latest.json` from the signatures, each package downloaded from
  this release's own folder, and `SHA256SUMS`;
- makes the release as a draft, uploads every file, then publishes it and
  marks it latest in one step, so an app or an install never sees a release
  with files missing. It never replaces the files of a release that's
  already out.

The release is public and read-only. The app holds no secret. Anyone can
download the installers.

### The install commands

```
curl -fsSL https://trymorse.xyz/install.sh | sh       # Mac and Linux
irm https://trymorse.xyz/install.ps1 | iex            # Windows, in PowerShell
```

The scripts are `site/install.sh` and `site/install.ps1`; the site's build
puts them at its root. Each finds the newest release (`MORSE_VERSION=2.0.8`
picks one), downloads this computer's file, checks it against `SHA256SUMS`,
installs it without asking for an admin password, and opens Morse. A file
downloaded this way isn't marked as coming from the internet, so neither
macOS nor Windows asks for permission to open it, signed or not.

## Set up once

### 1. GitHub settings

The workflow's own token makes the release. Set these in Settings → Secrets
and variables → Actions:

| Kind | Name | What |
|---|---|---|
| Variable | `MORSE_SUPABASE_URL` | The account service (sign in, credits, plans): Morse's backend on AWS, `PublicUrl` of the `morse-backend` stack ([infra/aws](../../infra/aws/README.md)). Built into every package. Required. |
| Variable | `MORSE_SUPABASE_ANON_KEY` | Its anon key, in Parameter Store at `/morse/backend/secret/anon-key`. Public by design: row-level security decides what each person may read. Required. |
| Variable | `MORSE_CLOUD_URL` | Morse's server for Morse's models (`cloud/`, the `morse-cloud` stack's `MorseCloudUrl`; `infra/aws/deploy.sh cloud`). Required. |
| Secret | `TAURI_SIGNING_PRIVATE_KEY` | Morse's update key (see below). Required: the host refuses an update without its signature. |
| Secret | `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | Its password. |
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
the same three names before `bun run release`. While developing,
`SUPABASE_URL`, `SUPABASE_ANON_KEY` and `MORSE_CLOUD_URL` in the service's
environment win over the file.

The signing and publish jobs run in an environment called `release`
(Settings → Environments). Set it up so only a release can reach the
secrets:

- **Secrets**: put the signing secrets above (`TAURI_SIGNING_*`,
  `MORSE_MAC_SIGN_*`, `MAC_CSC_*`, `APPLE_*`, `WIN_CSC_*`) in the
  environment's secrets, and delete them from the repository's. A
  repository secret can be read by any job of any workflow; an environment's
  only by a job that runs in it.
- **Deployment branches and tags**: selected, with the one tag rule `v*`.
  Then no job on a branch gets the secrets, even from a workflow someone
  changed on that branch.
- **Required reviewers**: add yourself. `release:follow --sign` gives your
  approval for the signing jobs, `--publish` for publishing too, so run them
  only for a tag you mean. GitHub asks for each job that runs in the environment as it starts:
  `mac` and `windows` together, then `sign`, then `publish`. The approval stays
  on the environment that holds the secrets: a step in the workflow file
  can't stand in for it, since whoever pushes the tag controls that file.

Run by hand, the same names are environment variables, with the Mac ones
spelled `CSC_LINK` and `CSC_KEY_PASSWORD`. Publishing needs the GitHub CLI
(`gh`), signed in with write access.

### 2. The update key

Every update package is signed with it, and the host installs only what it
signed. Make it once:

```bash
cd app && bun install
node node_modules/@tauri-apps/cli/tauri.js signer generate -w ~/morse-update.key
gh secret set TAURI_SIGNING_PRIVATE_KEY < ~/morse-update.key
gh secret set TAURI_SIGNING_PRIVATE_KEY_PASSWORD     # the password you chose
```

Put the public half (`~/morse-update.key.pub`, one line) in
`plugins.updater.pubkey` in `app/host/tauri.conf.json`. Keep the key and its
password in a password manager and nowhere in this repository. `release.mjs`
reads it only from `TAURI_SIGNING_PRIVATE_KEY`, never from a file or an
argument. **Losing it, or changing it, means the apps already out refuse
every later update**, and each person has to run the install command again.

### 3. Signing

**macOS: Morse's own certificate.** No Apple account needed. Without any
signature (an "ad-hoc" one, tied to one exact build) each update is a new app
to macOS, so it forgets the permissions people gave Morse (Accessibility,
Screen Recording) and asks again. Signed with the same certificate every
time, every version is the same app to macOS, and the Electron builds install
only an update signed with that certificate.

Make it once, on a Mac:

```
sh app/scripts/new-mac-certificate.sh ~/morse-signing
base64 -i ~/morse-signing/morse-mac-signing.p12 | gh secret set MORSE_MAC_SIGN_P12
gh secret set MORSE_MAC_SIGN_PASSWORD < ~/morse-signing/morse-mac-signing.password
```

`app/scripts/sign-mac.cjs` signs with it during the build: every piece of code
inside the app first (the audio helper, any other program), then the app,
with the hardened runtime and `app/host/entitlements.plist` (Apple Events and
audio input). It uses a keychain it makes and deletes. Keep the two files in a
password manager. **Losing them, or replacing the certificate, means Macs on
an Electron build refuse the update**, and macOS forgets the permissions. The
same goes for moving to a Developer ID later. The certificate is valid for 20
years.

**macOS: an Apple Developer ID**, instead, adds that the dmg opens without a
right-click → Open. With `CSC_LINK` set, `sign-mac.cjs` signs with it and
Morse's own certificate isn't used. With `APPLE_ID`,
`APPLE_APP_SPECIFIC_PASSWORD` and `APPLE_TEAM_ID` also set, it notarizes and
staples the app.

**Windows**: without signing, SmartScreen warns when someone runs a
downloaded installer (the install command isn't affected). With `WIN_CSC_LINK`
and `WIN_CSC_KEY_PASSWORD`, `release.mjs` imports the `.pfx` into the build
machine's certificate store and Tauri signs the app and the installer
(SHA-256, timestamped). Certificates on a hardware token or a cloud service
(Azure Trusted Signing, DigiCert KeyLocker) need `bundle.windows.signCommand`
in `app/host/tauri.conf.json` instead.

**Linux**: the AppImage isn't signed by the OS. The host's updater checks its
`.sig` like any other.

### 4. The icon

`node app/scripts/icon.mjs` draws it from Morse's mark and writes every size
the host packs into `app/host/icons/` (`tests/app/icon.test.js` checks they're
current). Run it on a Mac: the `.icns` needs macOS's `iconutil`.

## The pieces

| File | What |
|---|---|
| `app/updater.js` | Checks, downloads, says when ready, installs on quit or restart, never while busy. |
| `app/host/electron.js` | Gives `updater.js` the host's updater, with electron-updater's events. |
| `app/host/tauri.conf.json` | The host's packages, its bundle id (`app.morse.desktop`) and its update feed and key. |
| `app/host/windows/hooks.nsh` | The Windows installer's additions: the Electron install removed, `--force-run`. |
| `app/scripts/release.mjs` | `bun run release`: stage, build, sign, package, size budget; `--publish` publishes. |
| `app/scripts/stage.mjs` | Lays out the JavaScript the host carries, dependencies bundled. |
| `app/scripts/sign-mac.cjs` | Signs the Mac app with Morse's own certificate or a Developer ID. |
| `app/scripts/new-mac-certificate.sh` | Makes that certificate, once. |
| `app/scripts/feeds.mjs` | The file names, `latest.json`, the Electron `.yml` files, and the signature check. |
| `app/scripts/size-budget.mjs` | Fails a Mac or Windows package of 10,000,000 bytes or more. |
| `app/scripts/release-follow.mjs` | `bun run release:follow`: follows a release run, asks for a Mac again when none is free, approves only what it's told to. |
| `app/scripts/publish-release.mjs` | Checks the signatures, writes `latest.json` and `SHA256SUMS`, publishes. |
| `app/scripts/node-pins.mjs` | Writes `app/host/runtime.json`: the newest Node 24, checked against its signed `SHASUMS256.txt`. |
| `app/scripts/frida-pins.mjs` | Writes `app/ondemand/frida/`: Frida's lock file, its native parts' hashes, and `files.json` (every installed file's hash). |
| `app/daemon.js` | Makes sure the running service is this app's version; stops it for an update. |
| `src/service/version.js` | The version the service reports, the same as the app's. |
| `.github/workflows/release.yml` | Builds all three OSes on a tag and publishes them together. |
| `site/install.sh`, `site/install.ps1` | The install commands: newest release, checked, installed, opened. |
| `tests/app/release.test.js`, `release-follow.test.js`, `packaging.test.js`, `migration.test.js`, `nsis-hooks.test.js`, `sign-mac.test.js`, `updater.test.js`, `daemon.test.js`, `tests/adapters/frida-install.test.js`, `tests/site/install-script.test.js` | The tests for all of the above. |

### Moving a pin

- **Node.js**: `node app/scripts/node-pins.mjs` picks the newest 24.x, checks
  `SHASUMS256.txt` against the signature of one of Node's releasers (it needs
  `gpg`), and writes `app/host/runtime.json`. Commit it with a release.
- **Frida**: `node app/scripts/frida-pins.mjs <version>` writes the lock file
  and downloads each platform's native part to record its SHA-256 (checked
  against the one GitHub lists). Then it writes `files.json`: it downloads
  every package in the lock (each refused unless it matches the lock's
  sha512) and each native part, and records the SHA-256 of every file an
  install holds. `--files` redoes only `files.json`, from the lock and
  `binding.json` as they are. Set the same version in the root
  `package.json`'s `devDependencies` (the tests use it); a test fails if they
  differ.
- **REA**: `REA_PIN` in `src/rea/provision.js` and the root `devDependencies`.

## Trying it

- `bun run release` builds the packages for this OS in `app/dist/release/`
  (unsigned updates without `TAURI_SIGNING_PRIVATE_KEY`; it says so).
- Point a development build at another feed with `MORSE_UPDATE_URL` when it
  starts (the signature is still checked). A release build ignores it: its
  host neither passes it to the shell nor uses it, so build the host with
  `--debug` to try a feed. `MORSE_UPDATE_FIRST_CHECK_MS=3000` makes
  it check 3 seconds after start instead of a minute.
- To see a whole update: build twice (the second time with the version moved
  up in `app/package.json` and `src/service/version.js`), install the first,
  put the second's packages in a folder you serve over https, with the
  `latest.json` that `node app/scripts/publish-release.mjs --dry-run <folder>`
  writes there (change its `url`s to your folder), and start the first (a
  `--debug` build) with `MORSE_UPDATE_URL` pointing at it. `MORSE_DEBUG=1` prints what the updater
  does.
