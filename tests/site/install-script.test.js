// site/install.sh, run for real against a release on this computer: a fake
// curl on PATH answers for github.com from a folder, a fake uname plays other
// computers, and fake pgrep/pkill keep the test away from a Morse that's
// running. What's checked: the newest release is found, this computer's file
// is picked and checked against SHA256SUMS, Morse lands in place, and every
// failure installs nothing.
import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "site", "install.sh");
const MAC = process.platform === "darwin";
const skip = process.platform === "win32" && "install.sh is for macOS and Linux";

const FAKE_CURL = `#!/bin/sh
# curl as install.sh calls it, answering from $FIXTURE like GitHub would:
# a file that's there is 200, one that isn't is 404, and -w prints the code.
# $FIXTURE/offline: nothing answers. $FIXTURE/api-status: what the releases
# list answers instead of 200. $FIXTURE/drop: an app download starts (200)
# and the connection drops partway (curl exits 18).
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
if [ -f "$FIXTURE/offline" ]; then [ -n "$fmt" ] && printf 000; exit 6; fi
answer() { # file
  if [ -f "$1" ]; then [ -n "$out" ] && cp "$1" "$out"; code=200; else code=404; fi
  case "$fmt" in *http_code*) printf '%s' "$code" ;; esac
  exit 0
}
case "$url" in
  */releases/latest)
    [ -n "$fmt" ] && printf '%s' "https://github.com/sam-siavoshian/Morse/releases/tag/$(cat "$FIXTURE/latest")"
    exit 0 ;;
  https://api.github.com/repos/sam-siavoshian/Morse/releases*)
    if [ -f "$FIXTURE/api-status" ]; then printf '%s' "$(cat "$FIXTURE/api-status")"; exit 0; fi
    answer "$FIXTURE/releases.json" ;;
  */releases/download/*)
    rest=\${url#*/releases/download/}
    case "$url" in *SHA256SUMS) ;; *) if [ -f "$FIXTURE/drop" ]; then printf 200; exit 18; fi ;; esac
    answer "$FIXTURE/\${rest%%/*}/\${rest#*/}" ;;
  *) printf 000; exit 6 ;;
esac
`;

// GitHub's list of releases, newest first, as its API returns it: each one's
// tag, whether it's a pre-release, and its files.
function releasesJson(fixture, list) {
  const json = list.map(({ tag, pre = false, files }) => ({
    url: `https://api.github.com/repos/sam-siavoshian/Morse/releases/${tag}`,
    tag_name: tag, draft: false, prerelease: pre,
    assets: files.map((name) => ({ name, browser_download_url: `https://github.com/sam-siavoshian/Morse/releases/download/${tag}/${name}` })),
  }));
  writeFileSync(path.join(fixture, "releases.json"), JSON.stringify(json, null, 2));
}

function setup({ uname, latest = "v2.0.6" } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "morse-installsh-"));
  const bin = path.join(dir, "bin");
  const fixture = path.join(dir, "github");
  mkdirSync(bin);
  mkdirSync(fixture);
  mkdirSync(path.join(dir, "tmp")); // TMPDIR below: Linux's mktemp needs it there
  writeFileSync(path.join(fixture, "latest"), latest);
  writeFileSync(path.join(bin, "curl"), FAKE_CURL, { mode: 0o755 });
  writeFileSync(path.join(bin, "pgrep"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  writeFileSync(path.join(bin, "pkill"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  if (uname) writeFileSync(path.join(bin, "uname"), `#!/bin/sh\ncase "$1" in -s) echo ${uname[0]} ;; -m) echo ${uname[1]} ;; esac\n`, { mode: 0o755 });
  return { dir, bin, fixture, dest: path.join(dir, "Applications") };
}

// A release folder: the files and their SHA256SUMS.
async function release(fixture, tag, files, { badSum = "" } = {}) {
  const at = path.join(fixture, tag);
  mkdirSync(at, { recursive: true });
  const sums = [];
  for (const [name, make] of Object.entries(files)) {
    await make(path.join(at, name));
    const sum = createHash("sha256").update(readFileSync(path.join(at, name))).digest("hex");
    sums.push(`${name === badSum ? "0".repeat(64) : sum}  ${name}`);
  }
  writeFileSync(path.join(at, "SHA256SUMS"), sums.join("\n") + "\n");
}

function macZip(version) {
  return async (zip) => {
    const build = mkdtempSync(path.join(os.tmpdir(), "morse-installsh-app-"));
    mkdirSync(path.join(build, "Morse.app", "Contents", "MacOS"), { recursive: true });
    writeFileSync(path.join(build, "Morse.app", "Contents", "version.txt"), version);
    const r = await spawnAsync("/usr/bin/ditto", ["-c", "-k", "--keepParent", path.join(build, "Morse.app"), zip]);
    rmSync(build, { recursive: true, force: true });
    assert.equal(r.status, 0, `ditto: ${r.stderr}`);
  };
}

// spawnSync's result, without blocking: the tests below run at the same time.
function spawnAsync(cmd, args, opts) {
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { ...opts, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    p.stdout.setEncoding("utf8").on("data", (d) => (stdout += d));
    p.stderr.setEncoding("utf8").on("data", (d) => (stderr += d));
    p.on("error", (error) => resolve({ status: null, signal: null, stdout, stderr, error }));
    p.on("close", (status, signal) => resolve({ status, signal, stdout, stderr }));
  });
}

async function run(t, env = {}) {
  const r = await spawnAsync("/bin/sh", [SCRIPT], {
    timeout: 60_000,
    env: { PATH: `${t.bin}:/usr/bin:/bin:/usr/sbin:/sbin`, HOME: t.dir, TMPDIR: path.join(t.dir, "tmp"), FIXTURE: t.fixture, MORSE_INSTALL_DIR: t.dest, MORSE_NO_OPEN: "1", PERL_BADLANG: "0", ...env },
  });
  return { ...r, out: r.stdout + r.stderr, requests: existsSync(path.join(t.fixture, "requests")) ? readFileSync(path.join(t.fixture, "requests"), "utf8").trim().split("\n") : [] };
}
const tmpLeft = (t) => (existsSync(path.join(t.dir, "tmp")) ? readdirSync(path.join(t.dir, "tmp")) : []);

// Each test has its own folders and runs the installer in its own processes: they run at the same time.
describe("install.sh and install.ps1", { concurrency: true }, () => {
  test("on a Mac: the newest release's zip for this Mac, checked, then Morse.app in place", { skip: skip || (!MAC && "macOS only (ditto)") }, async () => {
    const t = setup({ uname: ["Darwin", "arm64"] });
    mkdirSync(path.join(t.dir, "tmp"));
    try {
      await release(t.fixture, "v2.0.6", { "Morse-2.0.6-mac-arm64.zip": macZip("2.0.6"), "Morse-2.0.6-mac-x64.zip": macZip("x64") });
      const r = await run(t);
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
      await release(t.fixture, "v2.0.7", { "Morse-2.0.7-mac-arm64.zip": macZip("2.0.7") });
      writeFileSync(path.join(t.fixture, "latest"), "v2.0.7");
      const again = await run(t);
      assert.equal(again.status, 0, again.out);
      assert.equal(readFileSync(path.join(t.dest, "Morse.app", "Contents", "version.txt"), "utf8"), "2.0.7");
    } finally { rmSync(t.dir, { recursive: true, force: true }); }
  });

  test("an Intel Mac gets the x64 zip; MORSE_VERSION installs that version", { skip: skip || (!MAC && "macOS only (ditto)") }, async () => {
    const t = setup({ uname: ["Darwin", "x86_64"] });
    try {
      await release(t.fixture, "v2.0.5", { "Morse-2.0.5-mac-arm64.zip": macZip("arm"), "Morse-2.0.5-mac-x64.zip": macZip("2.0.5-x64") });
      const r = await run(t, { MORSE_VERSION: "2.0.5" });
      assert.equal(r.status, 0, r.out);
      assert.equal(readFileSync(path.join(t.dest, "Morse.app", "Contents", "version.txt"), "utf8"), "2.0.5-x64");
      assert.ok(!r.requests.some((u) => u.endsWith("/releases/latest")), "a set version doesn't ask for the newest");
    } finally { rmSync(t.dir, { recursive: true, force: true }); }
  });

  test("a download that doesn't match SHA256SUMS installs nothing", { skip: skip || (!MAC && "macOS only (ditto)") }, async () => {
    const t = setup({ uname: ["Darwin", "arm64"] });
    try {
      await release(t.fixture, "v2.0.6", { "Morse-2.0.6-mac-arm64.zip": macZip("2.0.6") }, { badSum: "Morse-2.0.6-mac-arm64.zip" });
      const r = await run(t);
      assert.equal(r.status, 1);
      assert.match(r.out, /doesn't match its checksum\. Nothing was installed/);
      assert.ok(!existsSync(t.dest));
    } finally { rmSync(t.dir, { recursive: true, force: true }); }
  });

  test("a release without this computer's file, or a tag that isn't a version, installs nothing", { skip }, async () => {
    const t = setup({ uname: ["Darwin", "arm64"], latest: "v2.0.6" });
    try {
      await release(t.fixture, "v2.0.6", { "Morse-2.0.6-mac-x64.zip": (f) => writeFileSync(f, "x") });
      releasesJson(t.fixture, [{ tag: "v2.0.6", files: ["Morse-2.0.6-mac-x64.zip", "SHA256SUMS"] }]);
      let r = await run(t);
      assert.equal(r.status, 1);
      assert.match(r.out, /no Morse release has a download for a Mac with Apple silicon yet/);
      assert.doesNotMatch(r.out, /connection/, "it doesn't blame the connection");
      assert.ok(!r.requests.some((u) => u.endsWith(".zip")), "nothing downloaded");
      rmSync(path.join(t.fixture, "requests"), { force: true });
      for (const bad of ["latest", "releases", "v2.0.6;rm", "v2.0", "v2.0.6-beta.1", "v1.9.0", "v0.3.4"]) {
        writeFileSync(path.join(t.fixture, "latest"), bad);
        r = await run(t);
        assert.equal(r.status, 1, bad);
        assert.match(r.out, /no Morse release has a download/, bad);
        assert.ok(!r.requests.some((u) => u.includes(`/download/${bad}/`)), `${bad}: never put in a URL`);
        rmSync(path.join(t.fixture, "requests"), { force: true });
      }
      assert.ok(!existsSync(t.dest));
    } finally { rmSync(t.dir, { recursive: true, force: true }); }
  });

  test("while the latest release is still building, the newest one with this computer's file is installed", { skip: skip || (!MAC && "macOS only (ditto)") }, async () => {
    const t = setup({ uname: ["Darwin", "arm64"], latest: "v2.0.8" });
    try {
      // v2.0.8: Linux is up, the Mac file isn't yet. v2.1.0-beta: a pre-release.
      // v2.0.7: no SHA256SUMS. v2.0.6: complete. v0.3.4: the old Morse.
      await release(t.fixture, "v2.0.8", { "Morse-2.0.8-linux-x86_64.AppImage": (f) => writeFileSync(f, "x") });
      await release(t.fixture, "v2.0.6", { "Morse-2.0.6-mac-arm64.zip": macZip("2.0.6") });
      releasesJson(t.fixture, [
        { tag: "v2.0.8", files: ["Morse-2.0.8-linux-x86_64.AppImage", "SHA256SUMS"] },
        { tag: "v2.1.0", pre: true, files: ["Morse-2.1.0-mac-arm64.zip", "SHA256SUMS"] },
        { tag: "v2.0.7", files: ["Morse-2.0.7-mac-arm64.zip"] },
        { tag: "v2.0.6", files: ["Morse-2.0.6-mac-arm64.zip", "SHA256SUMS"] },
        { tag: "v0.3.4", files: ["Morse-0.3.4-mac-arm64.zip", "SHA256SUMS"] },
      ]);
      const r = await run(t);
      assert.equal(r.status, 0, r.out);
      assert.equal(readFileSync(path.join(t.dest, "Morse.app", "Contents", "version.txt"), "utf8"), "2.0.6");
      assert.ok(!r.requests.some((u) => /v2\.1\.0|v2\.0\.7|v0\.3\.4/.test(u)), "pre-releases, releases without SHA256SUMS and the old Morse are skipped");

      // Only the old Morse has a Mac file: nothing is installed.
      rmSync(t.dest, { recursive: true, force: true });
      releasesJson(t.fixture, [{ tag: "v2.0.8", files: ["Morse-2.0.8-linux-x86_64.AppImage", "SHA256SUMS"] }, { tag: "v0.3.4", files: ["Morse-0.3.4-mac-arm64.zip", "SHA256SUMS"] }]);
      const old = await run(t);
      assert.equal(old.status, 1);
      assert.match(old.out, /no Morse release has a download for a Mac with Apple silicon yet/);
      assert.ok(!existsSync(t.dest));
    } finally { rmSync(t.dir, { recursive: true, force: true }); }
  });

  test("no connection, or GitHub refusing the list, says so; MORSE_VERSION must be a Morse 2 version with this computer's file", { skip }, async () => {
    const t = setup({ uname: ["Darwin", "arm64"], latest: "v2.0.8" });
    try {
      writeFileSync(path.join(t.fixture, "offline"), "");
      let r = await run(t);
      assert.equal(r.status, 1);
      assert.match(r.out, /couldn't reach GitHub to find the newest Morse\. Check your connection/);
      rmSync(path.join(t.fixture, "offline"));

      writeFileSync(path.join(t.fixture, "api-status"), "403");
      r = await run(t);
      assert.equal(r.status, 1);
      assert.match(r.out, /GitHub didn't list Morse's releases \(it answered 403\)\. Run this again in a minute/);
      rmSync(path.join(t.fixture, "api-status"));

      for (const v of ["1.0.0", "0.3.4", "2.0", "2.0.6;rm -rf ~", "latest"]) {
        r = await run(t, { MORSE_VERSION: v });
        assert.equal(r.status, 1, v);
        assert.match(r.out, /isn't a Morse version \(like 2\.0\.6\)/, v);
      }
      r = await run(t, { MORSE_VERSION: "2.0.8" });
      assert.equal(r.status, 1);
      assert.match(r.out, /Morse 2\.0\.8 has no download for a Mac with Apple silicon/);
    } finally { rmSync(t.dir, { recursive: true, force: true }); }
  });

  test("on Linux: the x86_64 AppImage in ~/Applications, ready to run; other systems are told what to do", { skip }, async () => {
    const t = setup({ uname: ["Linux", "x86_64"] });
    try {
      await release(t.fixture, "v2.0.6", { "Morse-2.0.6-linux-x86_64.AppImage": (f) => writeFileSync(f, "#!/bin/sh\necho morse\n") });
      // The connection drops partway through the download: said plainly, nothing installed.
      writeFileSync(path.join(t.fixture, "drop"), "");
      const dropped = await run(t, { DISPLAY: "", WAYLAND_DISPLAY: "" });
      assert.equal(dropped.status, 1);
      assert.match(dropped.out, /the download stopped partway\. Check your connection/);
      assert.doesNotMatch(dropped.out, /answered 200/);
      assert.ok(!existsSync(path.join(t.dest, "Morse.AppImage")));
      rmSync(path.join(t.fixture, "drop"));

      const r = await run(t, { DISPLAY: "", WAYLAND_DISPLAY: "" });
      assert.equal(r.status, 0, r.out);
      const app = path.join(t.dest, "Morse.AppImage");
      assert.equal(statSync(app).mode & 0o777, 0o755);
      assert.match(r.out, /Run .*Morse\.AppImage to start it/);

      const arm = setup({ uname: ["Linux", "aarch64"] });
      try { assert.match((await run(arm)).out, /only built for x86_64 \(this computer is aarch64\)/); } finally { rmSync(arm.dir, { recursive: true, force: true }); }
      const win = setup({ uname: ["MINGW64_NT-10.0", "x86_64"] });
      try {
        const w = await run(win);
        assert.equal(w.status, 1);
        assert.match(w.out, /irm https:\/\/trymorse\.xyz\/install\.ps1 \| iex/);
        assert.deepEqual(w.requests, [], "nothing downloaded");
      } finally { rmSync(win.dir, { recursive: true, force: true }); }
    } finally { rmSync(t.dir, { recursive: true, force: true }); }
  });

  // install.ps1 can't run here (no PowerShell on the test machines), so this
  // holds what it must do: the same release choice as install.sh.
  test("install.ps1 falls back to the newest complete Morse 2 release and doesn't blame the connection for a missing build", () => {
    const ps1 = readFileSync(path.join(path.dirname(SCRIPT), "install.ps1"), "utf8");
    const versionRe = new RegExp(/Test-Version\(\$t\) \{ "\$t" -match '([^']+)'/.exec(ps1)[1]);
    for (const ok of ["v2.0.0", "v2.0.6", "v10.1.2"]) assert.ok(versionRe.test(ok), ok);
    for (const bad of ["v0.3.4", "v1.9.9", "v2.0", "v2.0.6-beta.1", "v2.0.6;x", "latest", ""]) assert.ok(!versionRe.test(bad), bad);
    assert.match(ps1, /releases\?per_page=30/, "reads the list of releases");
    assert.match(ps1, /\$rel\.draft -or \$rel\.prerelease -or -not \(Test-Version \$rel\.tag_name\)/, "skips drafts, pre-releases and the old Morse");
    assert.match(ps1, /-notcontains 'SHA256SUMS'/);
    const missing = /throw 'No Morse release has a download for Windows yet\.[^']*'/.exec(ps1)?.[0];
    assert.ok(missing && !/connection/i.test(missing), "a missing build isn't a connection problem");
    assert.match(ps1, /GitHub didn't list Morse's releases \(it answered \$code\)/);
  });


  // install.ps1, run for real when PowerShell is here (pwsh on PATH, or $PWSH):
  // stand-ins for Invoke-WebRequest, Invoke-RestMethod and Start-Process answer
  // from a folder, the way install.sh's fake curl does.
  const PWSH = process.env.PWSH || ["/usr/local/bin/pwsh", "/opt/homebrew/bin/pwsh", "/usr/bin/pwsh"].find((p) => existsSync(p));
  const PS_MOCKS = String.raw`
class FakeHttp : System.Exception { $Response; FakeHttp([int]$code) : base("HTTP $code") { $this.Response = [pscustomobject]@{ StatusCode = $code } } }
$F = $env:FIXTURE
function Answer($uri) {
  Add-Content -Path "$F/requests" -Value $uri
  if (Test-Path "$F/offline") { throw [System.Exception]::new('offline') }
  if ($uri -like 'https://api.github.com/*/releases/latest') {
    $tag = Get-Content "$F/latest" -Raw
    if (-not $tag) { throw [FakeHttp]::new(404) }
    return @{ json = [pscustomobject]@{ tag_name = $tag.Trim() } }
  }
  if ($uri -like 'https://api.github.com/*/releases?*') {
    if (Test-Path "$F/api-status") { throw [FakeHttp]::new([int](Get-Content "$F/api-status" -Raw)) }
    return @{ json = (Get-Content "$F/releases.json" -Raw | ConvertFrom-Json) }
  }
  $rest = $uri -replace '^https://github.com/[^/]+/[^/]+/releases/download/', ''
  $path = Join-Path $F $rest
  if (-not (Test-Path $path)) { throw [FakeHttp]::new(404) }
  return @{ path = $path }
}
function Invoke-RestMethod { param([switch]$UseBasicParsing, $Uri) (Answer $Uri).json }
function Invoke-WebRequest {
  param([switch]$UseBasicParsing, $Uri, $OutFile)
  $a = Answer $Uri
  if ($OutFile) { Copy-Item $a.path $OutFile } else { [pscustomobject]@{ Content = (Get-Content $a.path -Raw) } }
}
function Start-Process {
  param($FilePath, $ArgumentList, [switch]$PassThru)
  Copy-Item $FilePath "$F/ran.exe"
  Set-Content "$F/ran-args" ($ArgumentList -join ' ')
  [pscustomobject]@{ Handle = 1; ExitCode = 0 } | Add-Member -PassThru ScriptMethod WaitForExit { }
}
`;

  async function runPs(t, env = {}) {
    const harness = path.join(t.dir, "harness.ps1");
    writeFileSync(harness, `${PS_MOCKS}\n. '${path.join(path.dirname(SCRIPT), "install.ps1").replace(/'/g, "''")}'\n`);
    const r = await spawnAsync(PWSH, ["-NoProfile", "-NonInteractive", "-File", harness], { timeout: 60_000, env: { ...process.env, FIXTURE: t.fixture, MORSE_VERSION: "", ...env } });
    return { ...r, out: r.stdout + r.stderr, requests: existsSync(path.join(t.fixture, "requests")) ? readFileSync(path.join(t.fixture, "requests"), "utf8").trim().split(/\r?\n/) : [] };
  }

  test("install.ps1 run for real: the newest Windows installer, a fallback while the latest builds, and every failure installs nothing", { skip: !PWSH && "PowerShell isn't installed here" }, async () => {
    const t = setup({ latest: "v2.0.8" });
    try {
      const exe = (body) => (f) => writeFileSync(f, body);
      await release(t.fixture, "v2.0.8", { "Morse-2.0.8-win-x64.exe": exe("new") });
      let r = await runPs(t);
      assert.match(r.out, /Downloading Morse 2\.0\.8 \(Morse-2\.0\.8-win-x64\.exe\)[\s\S]*Done\./, r.out);
      assert.equal(readFileSync(path.join(t.fixture, "ran.exe"), "utf8"), "new");
      assert.equal(readFileSync(path.join(t.fixture, "ran-args"), "utf8").trim(), "/S --force-run");
      assert.ok(!r.requests.some((u) => u.includes("releases?")), "a complete latest release needs no list");

      // Latest is still building: v2.0.6 is the newest one with the installer.
      rmSync(path.join(t.fixture, "ran.exe"));
      writeFileSync(path.join(t.fixture, "latest"), "v2.0.9");
      await release(t.fixture, "v2.0.9", { "Morse-2.0.9-mac-arm64.zip": exe("mac") });
      await release(t.fixture, "v2.0.6", { "Morse-2.0.6-win-x64.exe": exe("older") });
      releasesJson(t.fixture, [
        { tag: "v2.0.9", files: ["Morse-2.0.9-mac-arm64.zip", "SHA256SUMS"] },
        { tag: "v2.1.0", pre: true, files: ["Morse-2.1.0-win-x64.exe", "SHA256SUMS"] },
        { tag: "v2.0.7", files: ["Morse-2.0.7-win-x64.exe"] },
        { tag: "v2.0.6", files: ["Morse-2.0.6-win-x64.exe", "SHA256SUMS"] },
        { tag: "v0.3.4", files: ["Morse-0.3.4-win-x64.exe", "SHA256SUMS"] },
      ]);
      r = await runPs(t);
      assert.match(r.out, /Downloading Morse 2\.0\.6/, r.out);
      assert.equal(readFileSync(path.join(t.fixture, "ran.exe"), "utf8"), "older");
      assert.ok(!r.requests.some((u) => /v2\.1\.0|v2\.0\.7|v0\.3\.4/.test(u)), "pre-releases, releases without SHA256SUMS and the old Morse are skipped");

      // Nothing has it yet / no connection / the list refused / a bad checksum / a bad version.
      rmSync(path.join(t.fixture, "ran.exe"));
      releasesJson(t.fixture, [{ tag: "v2.0.9", files: ["Morse-2.0.9-mac-arm64.zip", "SHA256SUMS"] }, { tag: "v0.3.4", files: ["Morse-0.3.4-win-x64.exe", "SHA256SUMS"] }]);
      assert.match((await runPs(t)).out, /No Morse release has a download for Windows yet\. Try again in a little while\./);
      writeFileSync(path.join(t.fixture, "offline"), "");
      assert.match((await runPs(t)).out, /Couldn't reach GitHub to find the newest Morse\. Check your connection/);
      rmSync(path.join(t.fixture, "offline"));
      writeFileSync(path.join(t.fixture, "api-status"), "403");
      assert.match((await runPs(t)).out, /GitHub didn't list Morse's releases \(it answered 403\)/);
      rmSync(path.join(t.fixture, "api-status"));
      writeFileSync(path.join(t.fixture, "latest"), "v2.0.8");
      await release(t.fixture, "v2.0.8", { "Morse-2.0.8-win-x64.exe": exe("new") }, { badSum: "Morse-2.0.8-win-x64.exe" });
      assert.match((await runPs(t)).out, /doesn't match its checksum\. Nothing was installed/);
      for (const v of ["1.0.0", "2.0", "2.0.6;calc"]) assert.match((await runPs(t, { MORSE_VERSION: v })).out, /isn't a Morse version \(like 2\.0\.6\)/, v);
      assert.match((await runPs(t, { MORSE_VERSION: "2.0.9" })).out, /Morse 2\.0\.9 has no download for Windows/);
      assert.ok(!existsSync(path.join(t.fixture, "ran.exe")), "no installer ran on any failure");
    } finally { rmSync(t.dir, { recursive: true, force: true }); }
  });

  // How install.sh looks. Off a terminal (these tests, CI logs, a pipe) and with
  // NO_COLOR: plain lines and not one escape code. On a terminal: the banner, a
  // tick per step, and the cursor given back at the end.
  const ESC = /\x1b/;
  const linux = (t) => release(t.fixture, "v2.0.6", { "Morse-2.0.6-linux-x86_64.AppImage": (f) => writeFileSync(f, "#!/bin/sh\necho morse\n") });

  test("install.sh parses as POSIX sh (and under dash, Ubuntu's sh)", { skip }, () => {
    const sh = spawnSync("/bin/sh", ["-n", SCRIPT], { encoding: "utf8" });
    assert.equal(sh.status, 0, sh.stderr);
    const dash = ["/bin/dash", "/usr/bin/dash", "/opt/homebrew/bin/dash"].find((p) => existsSync(p));
    if (dash) {
      const d = spawnSync(dash, ["-n", SCRIPT], { encoding: "utf8" });
      assert.equal(d.status, 0, d.stderr);
    }
  });

  test("off a terminal, or with NO_COLOR: plain lines, no escape codes, and the end says it's ready and done", { skip }, async () => {
    const t = setup({ uname: ["Linux", "x86_64"] });
    try {
      await linux(t);
      for (const env of [{}, { NO_COLOR: "1", TERM: "xterm-256color", COLORTERM: "truecolor", LANG: "en_US.UTF-8" }]) {
        const r = await run(t, { DISPLAY: "", WAYLAND_DISPLAY: "", ...env });
        assert.equal(r.status, 0, r.out);
        assert.doesNotMatch(r.out, ESC, "no escape codes");
        assert.match(r.out, /^Morse installer\n/);
        assert.match(r.out, /Found Morse 2\.0\.6 for Linux \(x86_64\)\nDownloading Morse 2\.0\.6 \(Morse-2\.0\.6-linux-x86_64\.AppImage\)\.\.\.\nDownloaded 1 KB\nChecked against SHA256SUMS\nInstalled in .*Morse\.AppImage\n/);
        assert.match(r.out, /Morse 2\.0\.6 is ready\.\nPress Ctrl\+Shift\+Space in any app to open Morse\.\nDone\. Morse updates itself from here\.\n$/);
      }
      // A failure: the same plain words on stderr.
      const bad = await run(t, { MORSE_VERSION: "nope" });
      assert.equal(bad.status, 1);
      assert.doesNotMatch(bad.out, ESC);
      assert.match(bad.stderr, /^Morse install: "nope" isn't a Morse version \(like 2\.0\.6\)\.\n$/);
    } finally { rmSync(t.dir, { recursive: true, force: true }); }
  });

  // util-linux script and BSD script take their arguments differently.
  const SCRIPT_BIN = ["/usr/bin/script"].find((p) => existsSync(p));
  async function runTty(t, env = {}) {
    const args = MAC ? ["-q", "/dev/null", "/bin/sh", SCRIPT] : ["-qec", `/bin/sh '${SCRIPT}'`, "/dev/null"];
    const r = await spawnAsync(SCRIPT_BIN, args, {
      timeout: 60_000,
      env: { PATH: `${t.bin}:/usr/bin:/bin:/usr/sbin:/sbin`, HOME: t.dir, TMPDIR: path.join(t.dir, "tmp"), FIXTURE: t.fixture, MORSE_INSTALL_DIR: t.dest, MORSE_NO_OPEN: "1", DISPLAY: "", WAYLAND_DISPLAY: "", TERM: "xterm-256color", LANG: "en_US.UTF-8", ...env },
    });
    return { ...r, out: r.stdout + r.stderr };
  }

  test("on a terminal: the banner, a tick per step, and the cursor given back; NO_COLOR still turns it all off", { skip: skip || (!SCRIPT_BIN && "no script(1) for a terminal") }, async () => {
    const t = setup({ uname: ["Linux", "x86_64"] });
    try {
      await linux(t);
      const r = await runTty(t);
      assert.equal(r.status, 0, r.out);
      assert.ok(existsSync(path.join(t.dest, "Morse.AppImage")));
      const text = r.out.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
      assert.match(text, /███╗   ███╗ ██████╗ ██████╗ ███████╗███████╗/, "the banner");
      assert.match(text, /−− −−− ·−· ··· ·/);
      assert.match(r.out, /\x1b\[38;5;117m███╗/, "256 colors: the banner's first line is sky blue");
      for (const line of ["✓ Found Morse 2.0.6 for Linux (x86_64)", "Downloading Morse 2.0.6 (Morse-2.0.6-linux-x86_64.AppImage)", "✓ Downloaded 1 KB in", "✓ Checked against SHA256SUMS", "✓ Installed in ", "Morse 2.0.6 is ready.", "Press Ctrl+Shift+Space in any app to open Morse."]) {
        assert.ok(text.includes(line), `${line}\n${text}`);
      }
      assert.ok(r.out.lastIndexOf("\x1b[?25h") > r.out.lastIndexOf("\x1b[?25l"), "the cursor is shown again");
      assert.deepEqual(tmpLeft(t), [], "nothing left in the temporary folder");

      // 24-bit color when the terminal says so.
      assert.match((await runTty(t, { COLORTERM: "truecolor" })).out, /\x1b\[38;2;125;211;252m███╗/);
      // A failure on a terminal: a red cross, the same words, cursor back.
      const bad = await runTty(t, { MORSE_VERSION: "2.0.9" });
      assert.notEqual(bad.status, 0);
      assert.match(bad.out.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, ""), /✗ Morse 2\.0\.9 has no download for Linux \(x86_64\)\./);
      assert.ok(bad.out.lastIndexOf("\x1b[?25h") > bad.out.lastIndexOf("\x1b[?25l"), "the cursor is shown again after a failure");

      // NO_COLOR, or a dumb terminal: plain, on a terminal too.
      for (const env of [{ NO_COLOR: "1" }, { TERM: "dumb" }]) {
        const plain = await runTty(t, env);
        assert.equal(plain.status, 0, plain.out);
        assert.doesNotMatch(plain.out, ESC, JSON.stringify(env));
        assert.match(plain.out, /Done\. Morse updates itself from here\./);
      }
      // No UTF-8: the ASCII banner and marks.
      const ascii = (await runTty(t, { LANG: "C", LC_ALL: "C" })).out.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
      assert.match(ascii, /\|  \\\/  \|\/ _ \\\|/, "the ASCII banner");
      assert.match(ascii, /\+ Checked against SHA256SUMS/);
      assert.doesNotMatch(ascii, /[✓█━]/);
    } finally { rmSync(t.dir, { recursive: true, force: true }); }
  });

  test("install.ps1 off a console, or with NO_COLOR: plain lines, no escape codes, and the end says it's ready and done", { skip: !PWSH && "PowerShell isn't installed here" }, async () => {
    const t = setup({ latest: "v2.0.8" });
    try {
      await release(t.fixture, "v2.0.8", { "Morse-2.0.8-win-x64.exe": (f) => writeFileSync(f, "new") });
      for (const env of [{}, { NO_COLOR: "1" }]) {
        const r = await runPs(t, env);
        assert.doesNotMatch(r.out, ESC, r.out);
        assert.match(r.out, /^Morse installer\r?\nFound Morse 2\.0\.8 for Windows\r?\nDownloading Morse 2\.0\.8 \(Morse-2\.0\.8-win-x64\.exe\)\.\.\.\r?\nDownloaded 1 KB in /, r.out);
        assert.match(r.out, /Morse 2\.0\.8 is ready\.\r?\nPress Ctrl\+Shift\+Space in any app to open Morse\.\r?\nDone\. /, r.out);
      }
      const bad = await runPs(t, { MORSE_VERSION: "2.0" });
      assert.doesNotMatch(bad.out, ESC);
      assert.match(bad.out, /Morse install: '2\.0' isn't a Morse version/);
    } finally { rmSync(t.dir, { recursive: true, force: true }); }
  });
});
