// Moving people from the Electron builds (2.0.7 and earlier) to the host:
// those apps update with their own code, which can't change any more
// (tests/app/fixtures/electron-mac-updater-2.0.7.js is that code, frozen). The
// host's Mac zip has to pass its checks: the right zip for the Mac, the
// Morse.app at the top, and a signature that meets the running app's
// designated requirement (Morse's certificate, Morse's bundle id).
import test from "node:test";
import assert from "node:assert/strict";
import { pickZip } from "./fixtures/electron-mac-updater-2.0.7.js";
import { names } from "../../app/scripts/feeds.mjs";

test("the Electron updater picks the host's zip for each kind of Mac", () => {
  const files = [names.macZip("2.0.8", "arm64"), names.macZip("2.0.8", "x64")].map((n) => ({ url: new URL(`https://github.com/sam-siavoshian/Morse/releases/download/v2.0.8/${n}`), info: { url: n } }));
  assert.equal(pickZip(files, true).info.url, "Morse-2.0.8-mac-arm64.zip");
  assert.equal(pickZip(files, false).info.url, "Morse-2.0.8-mac-x64.zip");
  // A Mac's feed never lists the update archives or the dmgs as zips.
  assert.ok(!names.macUpdate("2.0.8", "arm64").endsWith(".zip") && !names.macDmg("2.0.8", "arm64").endsWith(".zip"));
});

// The signature check itself (a 2.0.7 Mac accepting the host's zip signed with
// Morse's certificate, refusing another) is in tests/app/sign-mac.test.js, with
// the other tests that sign: they change the keychain search list, so they run
// one after another, never beside each other.
