// The NSIS installer's hooks (app/host/windows/hooks.nsh): moving a person
// from the Electron Morse (2.0.7 and earlier) to the host, and opening Morse
// after an install the Electron updater started with --force-run.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const HOOKS = path.join(ROOT, "app", "host", "windows", "hooks.nsh");
const nsh = readFileSync(HOOKS, "utf8");
const macro = (name) => nsh.slice(nsh.indexOf(`!macro ${name}`), nsh.indexOf("!macroend", nsh.indexOf(`!macro ${name}`)));

// electron-builder's install GUID: UUID v5 of the appId in its own namespace.
function uuidV5(name, ns) {
  const hash = createHash("sha1").update(Buffer.from(ns.replace(/-/g, ""), "hex")).update(name).digest();
  hash[6] = (hash[6] & 0x0f) | 0x50;
  hash[8] = (hash[8] & 0x3f) | 0x80;
  const h = hash.subarray(0, 16).toString("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

test("the Electron install is found where electron-builder put it", () => {
  assert.equal(uuidV5("app.morse.desktop", "50e065bc-3134-11e6-9bab-38c9862bdaf3"), "9dd29b8a-9b05-54b3-978f-fc113c057e9e");
  assert.match(nsh, /!define MORSE_ELECTRON_GUID "9dd29b8a-9b05-54b3-978f-fc113c057e9e"/);
  const pre = macro("NSIS_HOOK_PREINSTALL");
  assert.match(pre, /ReadRegStr \$0 HKCU "Software\\\$\{MORSE_ELECTRON_GUID\}" "InstallLocation"/);
  assert.match(pre, /StrCpy \$0 "\$LOCALAPPDATA\\Programs\\morse"/, "the per-user default when the registry has nothing");
});

test("its own uninstaller runs silently and waits, only on that folder, never on the new one", () => {
  const pre = macro("NSIS_HOOK_PREINSTALL");
  assert.match(pre, /\$\{If\} \$0 != \$INSTDIR\s+\$\{AndIf\} \$\{FileExists\} "\$0\\\$\{MORSE_ELECTRON_UNINSTALLER\}"/);
  assert.match(pre, /ExecWait '"\$0\\\$\{MORSE_ELECTRON_UNINSTALLER\}" \/S \/currentuser _\?=\$0' \$1/, "silent, per user, kept in place so ExecWait waits");
  assert.doesNotMatch(pre, /--updated/, "without --updated, the uninstaller removes the shortcuts and its entry too");
  // Cleanup only after it succeeded, and never a recursive delete.
  const cleanup = pre.slice(pre.indexOf("${Else}"));
  assert.ok(pre.indexOf("$1 != 0") < pre.indexOf("${Else}"));
  assert.match(cleanup, /RMDir "\$0"\n/);
  assert.doesNotMatch(nsh, /RMDir \/r|RMDir \/REBOOTOK|Delete \/REBOOTOK/);
  assert.match(cleanup, /DeleteRegKey HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\\$\{MORSE_ELECTRON_GUID\}"/);
  const code = nsh.replace(/^\s*;.*$/gm, "");
  assert.doesNotMatch(code, /APPDATA\\Morse|\.morse/, "the person's data is never touched");
  assert.doesNotMatch(code, /HKLM/, "per user only");
});

test("--force-run (the Electron updater's Restart to update, and install.ps1) opens Morse as the person", () => {
  const post = macro("NSIS_HOOK_POSTINSTALL");
  assert.match(post, /\$\{GetOptions\} \$0 "--force-run" \$0/);
  assert.match(post, /nsis_tauri_utils::RunAsUser "\$INSTDIR\\\$\{MAINBINARYNAME\}\.exe" ""\s+Pop \$0/, "RunAsUser leaves its result on the stack");
  // The stack is left as it was found: two saved registers in, two out; RunAsUser's result popped.
  const count = (body, re) => (body.match(re) || []).length;
  const pre = macro("NSIS_HOOK_PREINSTALL");
  assert.deepEqual([count(pre, /^\s*Push /gm), count(pre, /^\s*Pop /gm)], [2, 2]);
  assert.deepEqual([count(post, /^\s*Push /gm), count(post, /^\s*Pop /gm)], [1, 2]);
});

// Compiles with warnings as errors, inside the same includes Tauri's installer has.
let makensis = null;
try { execFileSync("makensis", ["-VERSION"], { stdio: "ignore" }); makensis = "makensis"; } catch {}
test("it compiles (makensis, warnings as errors)", { skip: !makensis && "makensis isn't installed (brew install makensis, apt install nsis)" }, () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "morse-nsis-"));
  try {
    // nsis_tauri_utils is a plugin Tauri downloads; here its call is replaced by what it leaves on the stack.
    writeFileSync(path.join(dir, "hooks.nsh"), nsh.replace(/nsis_tauri_utils::RunAsUser [^\n]*/, "Push 0"));
    writeFileSync(path.join(dir, "harness.nsi"), [
      "Unicode true", "!include LogicLib.nsh", "!include FileFunc.nsh",
      '!define MAINBINARYNAME "Morse"', '!include "hooks.nsh"',
      'OutFile "harness.exe"', "RequestExecutionLevel user", 'InstallDir "$LOCALAPPDATA\\Morse"',
      "Section Install", "  SetOutPath $INSTDIR", "  !insertmacro NSIS_HOOK_PREINSTALL", "  !insertmacro NSIS_HOOK_POSTINSTALL", "SectionEnd", "",
    ].join("\n"));
    execFileSync(makensis, ["-V2", "-WX", "harness.nsi"], { cwd: dir, stdio: "pipe" });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
