// electron-builder: how the Morse app is packaged and where it looks for
// updates. scripts/stage.mjs lays out the package in dist/stage first;
// `npm run dist` does both. Everything here is in docs/dev/releasing.md.
//
// The update feed is one setting: the HTTPS folder the app reads latest*.yml
// and the packages from. By default it's the newest GitHub release of this
// repository (scripts/publish-release.mjs puts every release there);
// MORSE_UPDATE_URL points a build somewhere else. It is written into the
// package (resources/app-update.yml) at build time; electron-updater reads it
// there. It holds no secret: the folder is public and read-only, and every
// file in it is checked against the SHA-512 in latest*.yml.
//
// Signing is set from the environment, never from this file:
//   macOS    MORSE_MAC_SIGN_P12, MORSE_MAC_SIGN_PASSWORD (Morse's own,
//            self-signed certificate; scripts/sign-mac.cjs signs with it)
//            or, with an Apple Developer ID instead:
//            CSC_LINK (the Developer ID Application certificate, .p12, base64 or a path)
//            CSC_KEY_PASSWORD
//            APPLE_ID, APPLE_APP_SPECIFIC_PASSWORD, APPLE_TEAM_ID (notarization)
//   Windows  WIN_CSC_LINK, WIN_CSC_KEY_PASSWORD (a code signing certificate, .pfx)
// Without them the build still works, unsigned, and still updates itself: on
// a Mac through app/mac-updater.js, which doesn't need a Developer ID.

const GITHUB_FEED = "https://github.com/sam-siavoshian/Morse/releases/latest/download";
const feed = ((process.env.MORSE_UPDATE_URL || "").trim() || GITHUB_FEED).replace(/\/+$/, "");
if (!/^https:\/\//.test(feed)) throw new Error(`MORSE_UPDATE_URL must be an https:// URL, got ${feed}`);
const notarize = !!(process.env.APPLE_ID && process.env.APPLE_APP_SPECIFIC_PASSWORD && process.env.APPLE_TEAM_ID);

/** @type {import("electron-builder").Configuration} */
module.exports = {
  appId: "app.morse.desktop",
  productName: "Morse",
  copyright: "Copyright © Morse",
  electronVersion: require("./package.json").devDependencies.electron,
  directories: { app: "dist/stage", output: "dist/release", buildResources: "build" },
  // The service and the Morse Backend run as their own processes from these
  // files (the app's Electron as Node), and the Docker mode builds its image
  // from backend/: they must be real files, not inside an asar archive.
  asar: false,
  files: ["**/*", "!**/*.map", "!**/{test,tests,__tests__}/**", "!**/*.md"],
  artifactName: "Morse-${version}-${os}-${arch}.${ext}",
  // Where updates come from.
  publish: [{ provider: "generic", url: feed, channel: "latest" }],
  // Signs the Mac app with Morse's own certificate, before the dmg and zip are made.
  afterPack: require("./scripts/sign-mac.cjs").afterPack,
  generateUpdatesFilesForAllChannels: false,

  mac: {
    category: "public.app-category.productivity",
    target: [
      { target: "dmg", arch: ["arm64", "x64"] },
      { target: "zip", arch: ["arm64", "x64"] }, // the zip is what an update downloads
    ],
    hardenedRuntime: true,
    gatekeeperAssess: false,
    entitlements: "build/entitlements.mac.plist",
    entitlementsInherit: "build/entitlements.mac.plist",
    // Morse's mark (the tray's radar) on its tile, drawn by scripts/icon.mjs.
    icon: "build/icon.icns",
    // Morse asks apps for their windows and controls through Apple Events.
    // NSAudioCaptureUsageDescription: what macOS shows when a feature the person allowed first
    // hears an app (native/morse-audio-tap; the same words as src/audio/tap.js USAGE).
    extendInfo: {
      NSAppleEventsUsageDescription: "Morse uses this to see and change the app you ask it to.",
      NSAudioCaptureUsageDescription: "Morse uses this to let a feature you allowed hear the app it adds to, for example to write lyrics for a song.",
    },
    notarize,
  },
  dmg: { sign: false },

  win: {
    target: [{ target: "nsis", arch: ["x64"] }],
    icon: "build/icon.png", // electron-builder makes the .ico from it
    // Signed when WIN_CSC_LINK / WIN_CSC_KEY_PASSWORD are set. A cloud signing
    // service (Azure Trusted Signing, a hardware token) goes in win.azureSignOptions or win.signtoolOptions.
  },
  nsis: {
    oneClick: true,
    perMachine: false,
    allowElevation: false,
    deleteAppDataOnUninstall: false,
  },

  linux: {
    target: [{ target: "AppImage", arch: ["x64"] }], // the AppImage is the Linux package that updates itself
    category: "Utility",
    icon: "build/icon.png",
  },
};
