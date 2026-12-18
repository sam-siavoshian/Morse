// backend/src/sensitive.js: keys, sign-ins and Morse's own folder are matched
// whatever the spelling: case, links, the macOS firmlink prefix, a path that
// doesn't exist yet.
import { test } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { promises as fs, realpathSync } from "node:fs";
import { isSensitive, sensitiveRoots, nameKey } from "../../backend/src/sensitive.js";

test("sensitive: by name, by real path and by identity", async () => {
  const home = realpathSync(await fs.mkdtemp(path.join(os.tmpdir(), "morse-sens-")));
  const morse = path.join(home, ".morse");
  await fs.mkdir(path.join(home, ".ssh"), { recursive: true });
  await fs.mkdir(morse, { recursive: true });
  await fs.writeFile(path.join(home, ".ssh", "id_ed25519"), "key");
  const roots = sensitiveRoots({ home, morse });
  try {
    assert.equal(isSensitive(path.join(home, ".ssh", "id_ed25519"), roots), true);
    assert.equal(isSensitive(path.join(home, ".ssh", "new-file"), roots), true, "a file that doesn't exist yet");
    assert.equal(isSensitive(path.join(home, ".aws", "credentials"), roots), true, "a root that doesn't exist yet");
    assert.equal(isSensitive(path.join(morse, "account.json"), roots), true);
    assert.equal(isSensitive(path.join(home, "notes.txt"), roots), false);
    assert.equal(isSensitive(home, roots), false, "the home folder itself is fine");

    // A link from an ordinary place into a sensitive one.
    await fs.symlink(path.join(home, ".ssh"), path.join(home, "innocent"));
    assert.equal(isSensitive(path.join(home, "innocent", "id_ed25519"), roots), true);

    if (process.platform === "darwin" || process.platform === "win32") {
      assert.equal(isSensitive(path.join(home, ".SSH", "id_ed25519"), roots), true, "another case on a caseless disk");
      assert.equal(isSensitive(path.join(home, ".Morse", "account.json"), roots), true);
    }
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
});

test("nameKey: the firmlink prefix and case, per platform", () => {
  assert.equal(nameKey("/System/Volumes/Data/Users/a/.ssh", "darwin"), "/users/a/.ssh");
  assert.equal(nameKey("/Users/A/.SSH", "darwin"), "/users/a/.ssh");
  assert.equal(nameKey("/home/A/.ssh", "linux"), "/home/A/.ssh", "Linux is case-sensitive");
});
