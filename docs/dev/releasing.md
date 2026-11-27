# Releasing

How a version of Morse gets to people: the setup you do once, then the three
commands for every release after it. [Morse Desktop](#morse-desktop), at the
end, covers building and signing the desktop app.

## The preview release (every push to main)

Before any version is released, people download Morse from the GitHub
pre-release tagged `preview`. The
[preview workflow](../../.github/workflows/preview.yml) makes it again on
every push to `main` (pushes that only change `docs/`, `site/`, `evals/` or
Markdown are skipped; run it by hand from the Actions tab any time):

1. **package**: `npm run check`, then `morse-cli.tgz` (`npm pack`, about 2 MB).
2. **desktop**: Morse Desktop on `ubuntu-latest`, `macos-latest` and
   `windows-latest`, signed when the secrets in
   [What signing needs](#what-signing-needs) are set. Without them the Mac
   app is signed ad hoc (Apple silicon won't open an app with no signature
   at all) and the job checks it with `codesign --verify` and starts it once.
3. **smoke**: install the packaged CLI with npm and check its version and
   `doctor --offline` on macOS, Windows and Linux; run the updater tests on
   macOS and Linux.
4. **release**: only when all of that worked. The `preview` tag moves to the
   commit, and the release's files are replaced, with `SHA256SUMS`. It stays
   a pre-release, so it never shows as the latest release.

The file names never change, so these addresses always give the newest
build (the README, `site/config.js`, `docs/desktop-app.md` and the
automatic updater use them):

| File | What it is |
|---|---|
| `Morse-mac-arm64.dmg`, `Morse-mac-x64.dmg` (and `.zip`) | Morse Desktop for Macs with Apple silicon, and with Intel |
| `Morse-Setup.exe`, `Morse-Setup-arm64.exe` | Morse Desktop for Windows, one installer per architecture (x64 keeps the old name) |
| `Morse-linux-x86_64.AppImage` | Morse Desktop for Linux |
| `morse-cli.tgz` | the `morse` command, packaged for npm |
| `SHA256SUMS` | the SHA-256 of each; the automatic updater checks against it |

at `https://github.com/sam-siavoshian/RRAA/releases/download/preview/<file>`.

The desktop app updates itself using `build.json`, `SHA256SUMS` and the
platform download. Mac updates use the `.zip` files; keep them alongside the
`.dmg` downloads. `tests/updater.test.js` covers the updater.

## Moving the downloads

Before the repository goes private, the downloads need a public home. A
private repository's release files need a GitHub login, so the site, the
README and every installed copy's updater would stop working.

Installed copies follow a move by themselves (`desktop-app/updater.js`).
When `build.json` has `"updates": "https://…"`, the updater reads
`build.json` at that address. If a build is there, the copy keeps the
address (`update-source.json` in its user data) and never asks GitHub again.
If nothing answers there yet, it stays where it is, so a pointer published
too early strands no one.

In this order:

1. **Set up the new home** at one https address that needs no login, such
   as `https://downloads.<company domain>/preview`, with the same file names
   as the preview release: `build.json`, `SHA256SUMS` and the downloads.
   The preview workflow then has to upload there too. That step depends on
   the host and isn't written yet.
2. **Set the repository variable `MORSE_UPDATES_URL`** to that address
   (Settings, Secrets and variables, Actions, Variables). The next preview
   puts it in `build.json`. The workflow refuses an address that isn't https.
3. **Wait.** A copy checks when it starts and every 4 hours, so it only
   moves when someone opens it. Keep the GitHub preview release up for weeks,
   and point the site, the README and `RELEASE` in `updater.js` at the new
   address.
4. **Make the repository private.** A copy that wasn't opened during step 3
   stays on the old address, and its owner has to download Morse again.

Once Morse is signed, a signed copy installs only updates signed by the same
company (`sameSignerProblem` in `desktop-app/signing.js`): the same Apple
team, or the same name on the Windows certificate. That holds whichever
address the update came from. Copies from before signing take any update that
matches `SHA256SUMS`, so the first signed build still reaches them.

## What one release makes

You push one tag, such as `v0.3.0`. The
[release workflow](../../.github/workflows/release.yml) then:

1. checks that the tag, `package.json` and `CHANGELOG.md` agree, and runs
   `npm ci`, `npm run check` and `npm test` (the same headless tests as CI).
   If anything fails, nothing is published.
2. builds the npm package. It installs the package once and runs
   `morse --version`, `morse help` and `morse setup --help` to be sure it
   works.
3. publishes `morse-cli` to npm with `npm publish --provenance`, if the
   `NPM_TOKEN` secret is set. Without it, the run says so and goes on.
4. makes the GitHub release, with the notes from that version's section of
   `CHANGELOG.md`, the npm package and its SHA-256. When
   `.github/workflows/release-desktop.yml` is there (Morse Desktop), the tag
   starts it too. The release waits for it and adds its AppImage, dmg and
   Windows installer.



Running the **Release** workflow by hand from the Actions tab is a dry run:
the same checks and files, `npm publish --dry-run`, and no release. Its files
are kept with the run.

The website is separate: the [Pages workflow](../../.github/workflows/pages.yml)
publishes it on every push to `main` that changes it.

## The first time

Do these once, in this order.

1. **Make `main` the default branch.** The repository's default branch is
   still `claude/optimistic-sagan-wnq3d2`. Push `main`
   (`git push origin main`), then on GitHub: **Settings → General → Default
   branch**, click the switch button, choose `main` and confirm. This
   matters because the `github-pages` environment only lets the default
   branch deploy, and the links in the README on npm point at `main`. The
   workflows themselves run on `main` and on tags whatever the default
   branch is.
2. **Turn on GitHub Pages.** **Settings → Pages → Build and deployment →
   Source: GitHub Actions.** Then run the **Pages** workflow from the Actions
   tab (or push to `main`). Check that
   https://getmorse.vercel.app/site/privacy.html opens. If the
   deploy says the branch isn't allowed, open **Settings → Environments →
   github-pages** and add `main` under deployment branches.
3. **Add the npm token.**
   - `npm view morse-cli` should say 404: the name is still free.
   - Sign in at npmjs.com (turn on two-factor authentication), then
     **Access Tokens → Generate New Token → Granular Access Token**:
     read and write, for all packages (a package that doesn't exist yet
     can't be picked). If your account asks for a second factor when
     publishing, turn on the token's option to bypass it, or the workflow
     can't publish.
   - On GitHub: **Settings → Secrets and variables → Actions → New
     repository secret**, name `NPM_TOKEN`, paste the token.
   - npm tokens that can publish expire. Write down the date and make a new
     one before then. The release only skips npm when the secret is missing,
     so an expired token fails the npm step (re-run it after replacing the
     secret).
4. **Optional: signing for Morse Desktop.** Unsigned builds work, but macOS
   and Windows warn people the first time they open them. Add the secrets in
   [What signing needs](#what-signing-needs) as repository secrets. Each
   platform signs only when its own are there.
5. **The first release, 0.2.0.** `package.json` already says 0.2.0 and the
   notes are under "Unreleased" in `CHANGELOG.md`. Before releasing, change
   the README where it says "not released yet" and "until the first npm
   release", and commit that. Then:

   ```bash
   git switch main && git pull
   npm run release -- 0.2.0 --dry-run
   npm run release -- 0.2.0
   git push --follow-tags origin main
   ```

## Every release after that

1. While you work, write what people will notice under `## Unreleased` in
   `CHANGELOG.md`, in plain words ([How Morse talks](../WRITING.md)).
2. Make the release on `main`, with a clean working tree:

   ```bash
   git switch main && git pull
   npm run release -- minor --dry-run   # what it would do, changing nothing
   npm run release -- minor             # or patch, major, or a version: 1.4.0
   ```

   `npm run release` ([scripts/release.js](../../scripts/release.js)) writes
   the new version into `package.json` and `package-lock.json`, moves the "Unreleased" notes under
   `## <version> (<date>)`, runs `npm run check` and `npm test`, commits
   `Release v<version>` and makes the tag. It stops, and puts the files
   back, if the checks fail. It never pushes. It prints the command.
   Changed your mind before pushing? `git tag -d v<version> && git reset
   --hard HEAD~1`.
3. Push the commit and the tag:

   ```bash
   git push --follow-tags origin main
   ```

   Watch **Actions → Release**. When it's done, the release is on the
   Releases page and `npm view morse-cli version` shows the new version.

## When something goes wrong

- **`npm run release` stops on a failed test**: nothing was committed or
  tagged, and the files are back as they were. The browser tests can time
  out on a busy computer. Run the file alone
  (`DISPLAY=:99 node --test --test-timeout=300000 tests/<file>.test.js`). If
  it passes, close what's busy and run `npm run release` again. If it fails
  again, fix it first.
- **The tag doesn't match `package.json`**: the release stops at the first
  step. Make tags with `npm run release`, not by hand.
- **A test fails in the workflow but not on your computer**: fix it on
  `main`, then delete the tag (`git push origin :refs/tags/v<version>` and
  `git tag -d v<version>`) and run `npm run release` again with the next
  patch version. A version that reached npm can't be published again.
- **npm was skipped or failed**: add or replace `NPM_TOKEN`, then **Re-run
  failed jobs** on the run. The npm step skips a version that is already on
  npm, so re-running is safe.
- **Morse Desktop failed**: the release still comes out, without the
  desktop files, and the run has a warning with a link to the desktop run.

## The version check

`morse doctor` tells people when a newer `morse-cli` is on npm
([daemon/update-check.js](../../daemon/update-check.js)): one request to
`https://registry.npmjs.org/morse-cli/latest`, at most once a day, kept in
`~/.morse/update-check.json`. `MORSE_NO_UPDATE_CHECK=1` turns it off and
`MORSE_UPDATE_REGISTRY` points it at another registry (the tests use a fake
one). Nothing else in Morse makes this request. The
[privacy policy](../privacy.md#checking-for-a-newer-version) says so.

## Morse Desktop

Morse Desktop (`desktop-app/`) ships as one download per platform: a Linux
AppImage, a macOS dmg and a Windows installer. Each carries its own Electron,
so people install nothing else. This section covers how they're built,
what signing needs, and what was checked.

### Build it

```bash
npm ci --prefix desktop-app      # electron-builder, once (desktop-app/node_modules, not committed)
npm run desktop:build            # this platform: on Linux, dist/desktop-app/Morse-<version>-linux-x86_64.AppImage
node desktop-app/build.js --mac  # or --win, --linux; --dir for the unpacked app only
```

`desktop-app/build.js`:

1. stages the app in `dist/desktop-app/app`: `desktop-app/`, `daemon/`,
   `core/`, `runtime/`, `design/tokens.css` and the one npm
   dependency (`@anthropic-ai/sdk` and what it needs), with a `package.json`
   whose `main` is `desktop-app/main.js`;
2. draws the icon (`desktop-app/mark.js`, the radar on a dark tile) and
   writes the macOS entitlements into `dist/desktop-app/res`;
3. runs electron-builder with `desktop-app/builder.config.js`.

Everything lands in `dist/`, which git ignores. On Linux the build uses the
Electron runtime already on the machine (`~/.cache/morse/electron`, the one
the tests use) when it's the pinned version (`ELECTRON_VERSION` in
`build.js`). Elsewhere electron-builder downloads it.

The package is locked down with Electron's fuses: it can't run as plain Node
(`ELECTRON_RUN_AS_NODE`), ignores `NODE_OPTIONS` and `--inspect`, and only
loads its own `app.asar`, checked against the hash stored at build time.

### What signing needs

Morse is signed as the company, so macOS and Windows show the company's
legal name, not a person's. Unsigned builds still work, but macOS and
Windows warn people the first time, and macOS hides the Open button unless
you right-click.

Each platform signs only when its own secrets are set, and the rules are
strict once any are:

- **A half-set group stops the build.** `desktop-app/build.js` checks the
  secrets before it starts (`signingPlan` in `desktop-app/signing.js`) and
  names the ones missing: an API key without its issuer, Azure without a
  publisher name, a `.p12` without its password.
- **The files are checked after the build.** `node desktop-app/signing.js`
  reads `dist/desktop-app/signing.json`, which the build writes, and checks
  the files against it. On macOS it checks the Developer ID, the team, the
  hardened runtime, the timestamp, the native picker helper, the stapled
  notarization ticket and Gatekeeper. On Windows it checks that every
  installer and `Morse.exe` has a valid, timestamped signature in the
  company's name. Both workflows run it right after the build, so an expired
  or mistyped secret fails the run instead of publishing unsigned files.
- With no secrets at all, nothing is checked, and the builds are unsigned
  as before.

#### Before you start: the company

Apple and Microsoft both check the company before they sign for it. Have
these ready:

- **A legal entity**, such as an LLC or a corporation. Apple doesn't accept
  a trade name ("doing business as") on its own.
- **A D-U-N-S number** for it. It's free from Dun & Bradstreet. Apple's
  [D-U-N-S lookup](https://developer.apple.com/enroll/duns-lookup/) finds
  the company's number or asks for one. A new number can take a couple of
  weeks.
- **A website on a domain the company owns, and an email address on it.**
  Apple checks the website. A `vercel.app` address may not count as the
  company's own.
- **The legal name exactly as registered.** Use the same spelling with
  Apple, with Microsoft and in the `AZURE_PUBLISHER_NAME` secret.
- **Someone who can sign agreements for the company.** That person becomes
  Apple's Account Holder.

#### macOS: a Developer ID, and notarization

1. **Enroll the company** in the
   [Apple Developer Program](https://developer.apple.com/programs/enroll/)
   (USD 99 a year) as an organization, with the D-U-N-S number. Apple may
   call to confirm.
2. **Make a Developer ID Application certificate.** Only the Account Holder
   can. In Keychain Access: Certificate Assistant, Request a Certificate From
   a Certificate Authority, saved to disk. On developer.apple.com:
   Certificates, IDs & Profiles, Certificates, +, **Developer ID
   Application**, and upload the request. Open the downloaded certificate so
   it's in your keychain, then export it with its private key as a `.p12`
   with a strong password. Keep the `.p12` and the password in the company's
   password manager.
3. **Make an App Store Connect API key for notarizing.** App Store Connect:
   Users and Access, Integrations, App Store Connect API, Team Keys, +, with
   Developer access. Download the `.p8` (Apple offers it once) and note the
   Key ID and the Issuer ID shown on that page. A team key belongs to the
   company, not to one person's Apple ID, so it keeps working when people
   leave.
4. **Add the secrets:**

| GitHub secret | What it is |
|---|---|
| `MAC_CSC_LINK` | The `.p12`, base64-encoded: `base64 -i developer-id.p12 \| pbcopy` |
| `MAC_CSC_KEY_PASSWORD` | The `.p12`'s password |
| `APPLE_API_KEY_P8` | The whole `.p8` file, `-----BEGIN PRIVATE KEY-----` line included |
| `APPLE_API_KEY_ID` | The key's Key ID |
| `APPLE_API_ISSUER` | The Issuer ID |
| `APPLE_TEAM_ID` | Optional with an API key: the 10-character team ID (Membership details). When it's set, the check also makes sure the app carries this team. |

The workflows write `APPLE_API_KEY_P8` to a file for the build and delete
it afterwards, and pass the `MAC_` and `APPLE_` secrets only to the macOS
job. An Apple ID still works instead of the key (`APPLE_ID`,
`APPLE_APP_SPECIFIC_PASSWORD` and `APPLE_TEAM_ID`), but it belongs to one
person.

The app is signed with the hardened runtime and these entitlements: JIT and
unsigned executable memory (Electron's JavaScript engine) and Apple Events
(Morse quits an open app through AppleScript before opening it again with
Morse. macOS asks once). `NSAppleEventsUsageDescription` says why. Unsigned
builds never ran with the hardened runtime, so the first signed build is the
first time it is on: try it as described in
[When the first signed build is out](#when-the-first-signed-build-is-out).

A Developer ID also keeps macOS permissions across updates. The ad hoc
signature changes with every build, so macOS can treat each update as a new
app and ask again for Accessibility (native controls) and Automation
(quitting an app). People are asked once more on the first signed update,
then not again.

#### Windows: Azure Trusted Signing

For a company, Azure Trusted Signing is the way that works in CI: Microsoft
keeps the key, the Basic plan has been about USD 10 a month, and
electron-builder already signs with it.

1. **Check that the company qualifies.** Microsoft has limited public
   signing by the company's country and by how long it has a verifiable
   business history. Read the current rules in the Trusted Signing docs
   before paying for anything.
2. **Create a Trusted Signing account** in the Azure portal (Basic plan).
   Its endpoint depends on the region, such as
   `https://eus.codesigning.azure.net` for East US.
3. **Validate the company's identity**: Identity validation, Public,
   Organization, with the legal name, address and registration details.
   Wait for it to be approved.
4. **Make a certificate profile** of type Public Trust from that identity.
5. **Give the workflow a way in.** In Microsoft Entra ID, App registrations,
   register an app (for example `morse-release-signing`) and give it a client
   secret. Write down when the secret expires. On the Trusted Signing
   account, Access control (IAM), give that app the **Trusted Signing
   Certificate Profile Signer** role.
6. **Add the secrets:**

| GitHub secret | What it is |
|---|---|
| `AZURE_TENANT_ID` | The directory (tenant) ID |
| `AZURE_CLIENT_ID` | The app registration's application (client) ID |
| `AZURE_CLIENT_SECRET` | Its client secret |
| `AZURE_SIGNING_ENDPOINT` | The account's endpoint, such as `https://eus.codesigning.azure.net` |
| `AZURE_SIGNING_ACCOUNT` | The Trusted Signing account's name |
| `AZURE_CERT_PROFILE` | The certificate profile's name |
| `AZURE_PUBLISHER_NAME` | The company's legal name exactly as validated. The check compares it with the name on the signature. |

**A certificate from a certificate authority** is the other way. Since June
2023 its key must stay on a hardware token or in the authority's cloud
service, so a new one can't be pasted into a secret as a `.pfx`. Signing
with a cloud service (DigiCert KeyLocker, SSL.com eSigner and the like)
needs that vendor's tool in a custom `win.signtoolOptions.sign` hook, which
isn't written. `WIN_CSC_LINK` (base64 of a `.pfx`) and
`WIN_CSC_KEY_PASSWORD` still work for an older certificate you have as a
file. An EV certificate no longer skips SmartScreen, so it isn't worth the
extra cost.

Signed or not, SmartScreen can still say “Windows protected your PC” until
the installer has been downloaded enough times. Signed, the warning names
the company instead of an unknown publisher, it clears sooner, and later
versions keep the reputation.

#### Linux

AppImages aren't signed. electron-builder's AppImage starts the app with
`--no-sandbox`, because Chromium's sandbox helper can't run from an AppImage's
mount and many distributions limit the other kind. The window only ever loads
Morse's own page, which is what the sandbox would protect.

#### When the first signed build is out

1. The Preview run is green, including **Signed the way the secrets say** on
   macOS and Windows. Its log names the company on each signature.
2. On a Mac, download the dmg in a browser and open Morse: no Open Anyway.
   Then try what the hardened runtime could break: **Open with Morse** on an
   app, quitting and reopening an app (macOS asks for Automation once),
   Native controls (Accessibility), and **Check for updates**.
3. On Windows, download the installer in a browser and run it. Its
   Properties, Digital Signatures, show the company.
4. Take out the "not signed yet" steps: `README.md` ("isn't notarized by
   Apple yet"), `site/index.html` (the install steps), `docs/desktop-app.md`
   ("Morse isn't signed yet") and the comment at the top of
   `desktop-app/updater.js`. The preview release notes change by themselves.
   Add a line under "Unreleased" in `CHANGELOG.md`.

### The release workflow

`.github/workflows/release-desktop.yml` builds all three when a tag like
`v0.2.1` is pushed (or by hand, from the Actions tab):

- `ubuntu-latest` makes the AppImage, `macos-latest` the dmg (arm64 and x64),
  `windows-latest` one installer per architecture (`Morse-Setup.exe` for x64,
  `Morse-Setup-arm64.exe` for arm64).
- Each job signs only when its secrets are set, and says in the log when it
  doesn't. Each platform's secrets reach only that platform's job. After the
  build, `node desktop-app/signing.js` fails the job if the files aren't
  signed the way the secrets say.
- Its own job attaches the files to a draft release for the tag. The
  [release workflow](#what-one-release-makes) waits for this one, takes its
  files too, and publishes the release with the notes and the npm package.
- The builds can only read the repo (they run npm packages' install scripts
  next to the signing secrets). Only the job that drafts the release can
  write. Each action is pinned to a commit, with its version in a comment: to
  update one, look up the new tag's commit (`git ls-remote
  https://github.com/actions/checkout refs/tags/v4`) and change both.
  `.github/workflows/release.yml` pins the same way, and
  `tests/round9.test.js` fails on an action pinned to a tag.

Add the secrets above under Settings, Secrets and variables, Actions.

### Check the downloads

After a release, on each platform, with the downloaded file (if one is
broken, delete it from the release and say so in the notes):

1. Open it. The window lists your apps. Nothing asks for permissions.
2. Choose a model and click **Check**.
3. **Open with Morse** on an app, make a change, Save; **Disconnect**. Quit
   Morse from the tray.
4. **Open with Morse** on Chrome: a window of its own opens; make a change on
   a website.
5. Open an app with mods from the Dock or Start menu: Morse opens it again
   with Morse (Always open with Morse). Log out and in: Morse is in the tray,
   without the window.

### What was checked

- **Linux (x64)**: the AppImage was built here (Electron 45) and its app
  opened under Xvfb: the window listed this machine's apps, the model
  answered, and it opened a packaged Tunes with Morse connected and
  disconnected it. `tests/desktop-app-ui.test.js` runs the same app
  unpackaged against Tunes, including the first run.
- **macOS**: the preview workflow builds the dmg and zip, and the app was used
  on a real Mac (open with ⌥Space, a change in Spotify, updating itself).
  **Windows**: built by the workflow, not opened yet.
- The tray menu and **Open at login** were not tried on a real desktop.

## Repository size

On `98bf072d` the files in the tree were 276,152,973 bytes, almost all pictures
and video. A checkout of this branch is 14,934,908 bytes, not counting `.git`. The UI catalog `npm run ui`
writes (`docs/ui/*.png`, `docs/ui/index.html`, `docs/ui/catalog.json`) is
gitignored. The launch films (100,464,140 bytes of video, GIF and poster files)
are not in the tree: the landing page shows the bar, not a film. Screenshots
nothing links were removed. Pictures the site and the guides show are still
there, recompressed.

Git history was not rewritten, so a full clone still downloads the old blobs.
`git clone --depth 1` gets the current tree. People who use Morse do not need a
clone: download the app from the
[preview release](#the-preview-release-every-push-to-main).
