// site/install.sh, run for real against a release on this computer: a fake
// curl on PATH answers for github.com from a folder, a fake uname plays other
// computers, and fake pgrep/pkill keep the test away from a Morse that's
// running. What's checked: the newest release is found, this computer's file
// is picked and checked against SHA256SUMS, Morse lands in place, and every
// failure installs nothing.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "site", "install.sh");
const MAC = process.platform === "darwin";
const skip = process.platform === "win32" && "install.sh is for macOS and Linux";

const FAKE_CURL = `#!/bin/sh
# curl as install.sh calls it, answering from $FIXTURE.
out=""; fmt=""; url=""
while [ $# -gt 0 ]; do
  case "$1" in
    -o) out=$2; shift ;;
    -w) fmt=$2; shift ;;
    --proto|--retry|--retry-delay) shift ;;
    https://*) url=$1 ;;
  esac
  shift
done
echo "$url" >> "$FIXTURE/requests"
case "$url" in
  */releases/latest)
    [ -n "$fmt" ] && printf '%s' "https://github.com/sam-siavoshian/Morse/releases/tag/$(cat "$FIXTURE/latest")"
    exit 0 ;;
  */releases/download/*)
    rest=\${url#*/releases/download/}
    f="$FIXTURE/\${rest%%/*}/\${rest#*/}"
    [ -f "$f" ] || exit 22
    cp "$f" "$out" ;;
  *) exit 6 ;;
esac
`;

function setup({ uname, latest = "v2.0.6" } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "morse-installsh-"));
  const bin = path.join(dir, "bin");
  const fixture = path.join(dir, "github");
  mkdirSync(bin);
  mkdirSync(fixture);
  writeFileSync(path.join(fixture, "latest"), latest);
  writeFileSync(path.join(bin, "curl"), FAKE_CURL, { mode: 0o755 });
  writeFileSync(path.join(bin, "pgrep"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  writeFileSync(path.join(bin, "pkill"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  if (uname) writeFileSync(path.join(bin, "uname"), `#!/bin/sh\ncase "$1" in -s) echo ${uname[0]} ;; -m) echo ${uname[1]} ;; esac\n`, { mode: 0o755 });
  return { dir, bin, fixture, dest: path.join(dir, "Applications") };
}

// A release folder: the files and their SHA256SUMS.
function release(fixture, tag, files, { badSum = "" } = {}) {
  const at = path.join(fixture, tag);
  mkdirSync(at, { recursive: true });
  const sums = [];
  for (const [name, make] of Object.entries(files)) {
    make(path.join(at, name));
    const sum = createHash("sha256").update(readFileSync(path.join(at, name))).digest("hex");
    sums.push(`${name === badSum ? "0".repeat(64) : sum}  ${name}`);
  }
  writeFileSync(path.join(at, "SHA256SUMS"), sums.join("\n") + "\n");
}

function macZip(version) {
  return (zip) => {
    const build = mkdtempSync(path.join(os.tmpdir(), "morse-installsh-app-"));
    mkdirSync(path.join(build, "Morse.app", "Contents", "MacOS"), { recursive: true });
    writeFileSync(path.join(build, "Morse.app", "Contents", "version.txt"), version);
    execFileSync("/usr/bin/ditto", ["-c", "-k", "--keepParent", path.join(build, "Morse.app"), zip]);
    rmSync(build, { recursive: true, force: true });
  };
}

function run(t, env = {}) {
  const r = spawnSync("/bin/sh", [SCRIPT], {
    encoding: "utf8",
    timeout: 60_000,
    env: { PATH: `${t.bin}:/usr/bin:/bin:/usr/sbin:/sbin`, HOME: t.dir, TMPDIR: path.join(t.dir, "tmp"), FIXTURE: t.fixture, MORSE_INSTALL_DIR: t.dest, MORSE_NO_OPEN: "1", ...env },
  });
  return { ...r, out: r.stdout + r.stderr, requests: existsSync(path.join(t.fixture, "requests")) ? readFileSync(path.join(t.fixture, "requests"), "utf8").trim().split("\n") : [] };
}
const tmpLeft = (t) => (existsSync(path.join(t.dir, "tmp")) ? readdirSync(path.join(t.dir, "tmp")) : []);

test("on a Mac: the newest release's zip for this Mac, checked, then Morse.app in place", { skip: skip || (!MAC && "macOS only (ditto)") }, () => {
  const t = setup({ uname: ["Darwin", "arm64"] });
  mkdirSync(path.join(t.dir, "tmp"));
  try {
    release(t.fixture, "v2.0.6", { "Morse-2.0.6-mac-arm64.zip": macZip("2.0.6"), "Morse-2.0.6-mac-x64.zip": macZip("x64") });
    const r = run(t);
    assert.equal(r.status, 0, r.out);
    assert.equal(readFileSync(path.join(t.dest, "Morse.app", "Contents", "version.txt"), "utf8"), "2.0.6");
    assert.match(r.out, /Downloading Morse 2\.0\.6 \(Morse-2\.0\.6-mac-arm64\.zip\)/);
    assert.deepEqual(r.requests, [
      "https://github.com/sam-siavoshian/Morse/releases/latest",
      "https://github.com/sam-siavoshian/Morse/releases/download/v2.0.6/SHA256SUMS",
      "https://github.com/sam-siavoshian/Morse/releases/download/v2.0.6/Morse-2.0.6-mac-arm64.zip",
    ]);
    assert.equal(spawnSync("/usr/bin/xattr", ["-p", "com.apple.quarantine", path.join(t.dest, "Morse.app")]).status, 1, "no quarantine flag");
    assert.deepEqual(tmpLeft(t), [], "nothing left in the temporary folder");

    // Again, over the copy that's there: replaced.
    rmSync(path.join(t.fixture, "requests"));
    release(t.fixture, "v2.0.7", { "Morse-2.0.7-mac-arm64.zip": macZip("2.0.7") });
    writeFileSync(path.join(t.fixture, "latest"), "v2.0.7");
    const again = run(t);
    assert.equal(again.status, 0, again.out);
    assert.equal(readFileSync(path.join(t.dest, "Morse.app", "Contents", "version.txt"), "utf8"), "2.0.7");
  } finally { rmSync(t.dir, { recursive: true, force: true }); }
});

test("an Intel Mac gets the x64 zip; MORSE_VERSION installs that version", { skip: skip || (!MAC && "macOS only (ditto)") }, () => {
  const t = setup({ uname: ["Darwin", "x86_64"] });
  try {
    release(t.fixture, "v2.0.5", { "Morse-2.0.5-mac-arm64.zip": macZip("arm"), "Morse-2.0.5-mac-x64.zip": macZip("2.0.5-x64") });
    const r = run(t, { MORSE_VERSION: "2.0.5" });
    assert.equal(r.status, 0, r.out);
    assert.equal(readFileSync(path.join(t.dest, "Morse.app", "Contents", "version.txt"), "utf8"), "2.0.5-x64");
    assert.ok(!r.requests.some((u) => u.endsWith("/releases/latest")), "a set version doesn't ask for the newest");
  } finally { rmSync(t.dir, { recursive: true, force: true }); }
});

test("a download that doesn't match SHA256SUMS installs nothing", { skip: skip || (!MAC && "macOS only (ditto)") }, () => {
  const t = setup({ uname: ["Darwin", "arm64"] });
  try {
    release(t.fixture, "v2.0.6", { "Morse-2.0.6-mac-arm64.zip": macZip("2.0.6") }, { badSum: "Morse-2.0.6-mac-arm64.zip" });
    const r = run(t);
    assert.equal(r.status, 1);
    assert.match(r.out, /doesn't match its checksum\. Nothing was installed/);
    assert.ok(!existsSync(t.dest));
  } finally { rmSync(t.dir, { recursive: true, force: true }); }
});

test("a release without this computer's file, or a tag that isn't a version, installs nothing", { skip }, () => {
  const t = setup({ uname: ["Darwin", "arm64"], latest: "v2.0.6" });
  try {
    release(t.fixture, "v2.0.6", { "Morse-2.0.6-mac-x64.zip": (f) => writeFileSync(f, "x") });
    let r = run(t);
    assert.equal(r.status, 1);
    assert.match(r.out, /couldn't download .*Morse-2\.0\.6-mac-arm64\.zip/);
    rmSync(path.join(t.fixture, "requests"), { force: true });
    for (const bad of ["latest", "v2.0.6;rm", "v2.0", "v2.0.6-beta.1"]) {
      writeFileSync(path.join(t.fixture, "latest"), bad);
      r = run(t);
      assert.equal(r.status, 1, bad);
      assert.match(r.out, /no Morse release found/, bad);
      assert.equal(r.requests.filter((u) => u.includes("/download/")).length, 0, `${bad}: nothing downloaded`);
      rmSync(path.join(t.fixture, "requests"), { force: true });
    }
    assert.ok(!existsSync(t.dest));
  } finally { rmSync(t.dir, { recursive: true, force: true }); }
});

test("on Linux: the x86_64 AppImage in ~/Applications, ready to run; other systems are told what to do", { skip }, () => {
  const t = setup({ uname: ["Linux", "x86_64"] });
  try {
    release(t.fixture, "v2.0.6", { "Morse-2.0.6-linux-x86_64.AppImage": (f) => writeFileSync(f, "#!/bin/sh\necho morse\n") });
    const r = run(t, { DISPLAY: "", WAYLAND_DISPLAY: "" });
    assert.equal(r.status, 0, r.out);
    const app = path.join(t.dest, "Morse.AppImage");
    assert.equal(statSync(app).mode & 0o777, 0o755);
    assert.match(r.out, /Run .*Morse\.AppImage to start it/);

    const arm = setup({ uname: ["Linux", "aarch64"] });
    try { assert.match(run(arm).out, /only built for x86_64 \(this computer is aarch64\)/); } finally { rmSync(arm.dir, { recursive: true, force: true }); }
    const win = setup({ uname: ["MINGW64_NT-10.0", "x86_64"] });
    try {
      const w = run(win);
      assert.equal(w.status, 1);
      assert.match(w.out, /irm https:\/\/getmorse\.vercel\.app\/install\.ps1 \| iex/);
      assert.deepEqual(w.requests, [], "nothing downloaded");
    } finally { rmSync(win.dir, { recursive: true, force: true }); }
  } finally { rmSync(t.dir, { recursive: true, force: true }); }
});
