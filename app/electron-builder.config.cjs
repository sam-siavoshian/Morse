// electron-builder: how the Morse app is packaged and where it looks for
// updates. scripts/stage.mjs lays out the package in dist/stage first;
// `npm run dist` does both. Everything here is in docs/dev/releasing.md.
//
// The update feed is one setting: MORSE_UPDATE_URL, the HTTPS folder the
// release files are uploaded to (a Supabase Storage bucket, S3, R2, any static
// host). It is written into the package (resources/app-update.yml) at build
// time; electron-updater reads it there. It holds no secret: the folder is
// public, read-only, and the files in it are signed.
//
// Signing is set from the environment, never from this file:
//   macOS    CSC_LINK (the Developer ID Application certificate, .p12, base64 or a path)
//            CSC_KEY_PASSWORD
//            APPLE_ID, APPLE_APP_SPECIFIC_PASSWORD, APPLE_TEAM_ID (notarization)
//   Windows  WIN_CSC_LINK, WIN_CSC_KEY_PASSWORD (a code signing certificate, .pfx)
// Without them the build still works, unsigned: fine for trying a package,
// but macOS won't install updates into an unsigned app.

const feed = (process.env.MORSE_UPDATE_URL || "").trim().replace(/\/+$/, "");
if (feed && !/^https:\/\//.test(feed)) throw new Error(`MORSE_UPDATE_URL must be an https:// URL, got ${feed}`);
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
  // Where updates come from. Without MORSE_UPDATE_URL the package doesn't update itself.
  publish: feed ? [{ provider: "generic", url: feed, channel: "latest" }] : null,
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
    // Morse asks apps for their windows and controls through Apple Events.
    extendInfo: { NSAppleEventsUsageDescription: "Morse uses this to see and change the app you ask it to." },
    notarize,
  },
  dmg: { sign: false },

  win: {
    target: [{ target: "nsis", arch: ["x64"] }],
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
  },
};
