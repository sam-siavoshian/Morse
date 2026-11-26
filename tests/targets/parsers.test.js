// The pure parsers: binary headers, plists, process listings, codesign output.
import { test } from "node:test";
import assert from "node:assert/strict";

import { classifyHeader, isManagedPe } from "../../src/targets/binary.js";
import { parsePlist, parseBinaryPlist, parsePlistBuffer } from "../../src/targets/plist.js";
import { parseCodesign, isSipProtected } from "../../src/targets/signing.js";
import { appPackage } from "../../src/targets/bundle.js";
import { parsePs, parsePsComm, parseWinProcesses, parseTasklist, parseLinuxGeometry } from "../../src/targets/host.js";
import { elf, macho, pe, asar, plistXml, makeHost } from "./helpers.js";

test("classifyHeader names architectures the way process.arch does", () => {
  assert.deepEqual(classifyHeader(elf({ machine: 0x3e })), { format: "elf", arch: "x64", bits: 64, endian: "little" });
  assert.equal(classifyHeader(elf({ machine: 0xb7 })).arch, "arm64");
  assert.deepEqual(classifyHeader(macho({ cpu: 0x0100000c })), { format: "macho", arch: "arm64", bits: 64, endian: "little" });
  assert.equal(classifyHeader(macho({ cpu: 0x01000007 })).arch, "x64");
  assert.deepEqual(classifyHeader(pe()), { format: "pe", arch: "x64", bits: 64, endian: "little" });
  assert.deepEqual(classifyHeader(pe({ machine: 0x14c })), { format: "pe", arch: "ia32", bits: 32, endian: "little" });
});

test("classifyHeader: a fat Mach-O is universal, a Java class file is not Mach-O", () => {
  const fat = Buffer.alloc(8); fat.writeUInt32BE(0xcafebabe, 0); fat.writeUInt32BE(2, 4);
  assert.equal(classifyHeader(fat).arch, "universal");
  const cls = Buffer.alloc(8); cls.writeUInt32BE(0xcafebabe, 0); cls.writeUInt32BE(0x00000041, 4); // Java 21
  assert.equal(classifyHeader(cls).format, null);
});

test("classifyHeader: junk and short buffers are not binaries", () => {
  assert.equal(classifyHeader(Buffer.from([1, 2, 3, 4])).format, null);
  assert.equal(classifyHeader(Buffer.alloc(2)).format, null);
  assert.equal(classifyHeader(null).format, null);
  assert.equal(classifyHeader(Buffer.from("#!/bin/sh\n")).format, null);
});

test("isManagedPe reads the CLR header, not the file name", () => {
  assert.equal(isManagedPe(pe({ managed: true })), true);
  assert.equal(isManagedPe(pe()), false);
  assert.equal(isManagedPe(elf()), false);
  assert.equal(isManagedPe(pe({ managed: true }).subarray(0, 0x100)), false); // truncated read
});

test("parsePlist keeps only the top-level dict and unescapes entities", () => {
  const p = parsePlist(`<plist><dict><key>CFBundleName</key><string>A &amp; B</string>
    <key>Sub</key><dict><key>Inner</key><string>x</string></dict>
    <key>Flag</key><true/><key>N</key><integer>3</integer></dict></plist>`);
  assert.deepEqual(p, { CFBundleName: "A & B", Flag: true, N: 3 });
});

test("parseBinaryPlist reads a plist written by Python's plistlib", () => {
  // plistlib.dumps({...}, fmt=FMT_BINARY), base64.
  const buf = Buffer.from("YnBsaXN0MDDYAQIDBAUGBwgJDA0ODxARFFNBcnJfEBJDRkJ1bmRsZUlkZW50aWZpZXJcQ0ZCdW5kbGVOYW1lXxAaQ0ZCdW5kbGVTaG9ydFZlcnNpb25TdHJpbmdVQ291bnRbTFNVSUVsZW1lbnRWTmVzdGVkU1VuaaIKC1FhUWJfEA9jb20uZXhhbXBsZS5iaW5TQmluVTMuMi4xEAcJ0RITVUlubmVyUXhmAEMAYQBmAOkAICcTCBkdMj9cYm51eXx+gJKWnJ6foqiqAAAAAAAAAQEAAAAAAAAAFQAAAAAAAAAAAAAAAAAAALc=", "base64");
  assert.deepEqual(parsePlistBuffer(buf), {
    Arr: ["a", "b"], CFBundleIdentifier: "com.example.bin", CFBundleName: "Bin",
    CFBundleShortVersionString: "3.2.1", Count: 7, LSUIElement: true, Nested: { Inner: "x" }, Uni: "Café ✓",
  });
  assert.equal(parseBinaryPlist(buf.subarray(0, 50)), null, "truncated input is rejected, not thrown");
  assert.equal(parseBinaryPlist(Buffer.from("not bplist")), null);
});

test("appPackage reads package.json out of an asar without unpacking it", () => {
  const host = makeHost({ files: { "/opt/x/resources/app.asar": asar({ "index.js": "x".repeat(500), "package.json": JSON.stringify({ productName: "Ex", name: "ex", version: "9.1.0" }) }) } });
  assert.deepEqual(appPackage(host, { resources: "/opt/x/resources" }), { name: "Ex", version: "9.1.0" });
});

test("parsePs reads pid, ppid, numeric uid and the full command line", () => {
  const rows = parsePs("    1     0     0 /sbin/init splash\n  812     1   501 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome --flag\n\n");
  assert.deepEqual(rows, [
    { pid: 1, ppid: 0, uid: 0, exe: "", cmd: "/sbin/init splash" },
    { pid: 812, ppid: 1, uid: 501, exe: "", cmd: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --flag" },
  ]);
  const comm = parsePsComm("  812 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome\n");
  assert.equal(comm.get(812), "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome");
});

test("parseWinProcesses accepts one object or an array; parseTasklist strips the domain", () => {
  assert.deepEqual(parseWinProcesses('{"ProcessId":4,"ParentProcessId":0,"ExecutablePath":null,"CommandLine":null}'),
    [{ pid: 4, ppid: 0, uid: null, exe: "", cmd: "" }]);
  assert.equal(parseWinProcesses("\uFEFF[{\"ProcessId\":10,\"ParentProcessId\":4,\"ExecutablePath\":\"C:\\\\a.exe\",\"CommandLine\":\"a\"}]")[0].exe, "C:\\a.exe");
  assert.deepEqual(parseWinProcesses('[{"ProcessId":12,"ParentProcessId":4,"ExecutablePath":"C:\\\\Windows\\\\System32\\\\notepad.exe","CommandLine":"notepad","SessionId":1,"Windowed":true}]')[0],
    { pid: 12, ppid: 4, uid: null, exe: "C:\\Windows\\System32\\notepad.exe", cmd: "notepad", session: 1, windowed: true }, "the session and whether it has a window");
  assert.deepEqual(parseWinProcesses("not json"), []);
  const users = parseTasklist([
    '"System","4","Services","0","144 K","Unknown","N/A","0:10:00","N/A"',
    '"Chat.exe","5120","Console","1","200,000 K","Running","DESKTOP-1\\Sam","0:00:05","Chat"',
  ].join("\r\n"));
  assert.equal(users.get(5120), "Sam");
  assert.equal(users.has(4), false, "N/A means unknown, not a user called N/A");
});

test("parseLinuxGeometry", () => {
  assert.deepEqual(parseLinuxGeometry("WINDOW=1\nX=10\nY=-20\nWIDTH=800\nHEIGHT=600\nSCREEN=0\n"), { x: 10, y: -20, width: 800, height: 600 });
  assert.equal(parseLinuxGeometry("X=0\nY=0\nWIDTH=0\nHEIGHT=0\n"), null);
  assert.equal(parseLinuxGeometry(null), null);
});

// Real `codesign --display --verbose=2 --entitlements :-` output: report on
// stderr, entitlements plist on stdout (the host joins them).
const CODESIGN_HARDENED = `Executable=/Applications/Slack.app/Contents/MacOS/Slack
Identifier=com.tinyspeck.slackmacgap
Format=app bundle with Mach-O universal (x86_64 arm64)
CodeDirectory v=20500 size=1234 flags=0x10000(runtime) hashes=27+7 location=embedded
Signature size=9068
Authority=Developer ID Application: Slack Technologies, Inc. (BQR82RBBHL)
Authority=Developer ID Certification Authority
Authority=Apple Root CA
TeamIdentifier=BQR82RBBHL
Runtime Version=14.0.0
${plistXml({ "com.apple.security.cs.allow-jit": true, "com.apple.security.device.camera": true })}`;

test("parseCodesign: hardened runtime without get-task-allow", () => {
  const s = parseCodesign(CODESIGN_HARDENED);
  assert.equal(s.signed, true);
  assert.equal(s.hardened, true);
  assert.equal(s.getTaskAllow, false);
  assert.equal(s.teamId, "BQR82RBBHL");
  assert.match(s.authority, /Slack Technologies/);
  assert.equal(s.entitlements["com.apple.security.cs.allow-jit"], true);
});

test("parseCodesign: get-task-allow in the XML entitlements is seen", () => {
  const out = CODESIGN_HARDENED.replace(/<\?xml[\s\S]*<\/plist>\n/, plistXml({ "com.apple.security.get-task-allow": true }));
  const s = parseCodesign(out);
  assert.equal(s.getTaskAllow, true);
  assert.equal(s.entitlements["com.apple.security.get-task-allow"], true, "keyed by the real entitlement name");
});

test("parseCodesign: old [Key]/[Value] entitlement format", () => {
  const s = parseCodesign("CodeDirectory v=20400 size=1 flags=0x10000(runtime) hashes=1\nIdentifier=x\n[Dict]\n\t[Key] com.apple.security.get-task-allow\n\t[Value]\n\t\t[Bool] true\n");
  assert.equal(s.getTaskAllow, true);
});

test("parseCodesign: unsigned, ad-hoc, not hardened, and no output", () => {
  assert.deepEqual(
    (({ signed, hardened }) => ({ signed, hardened }))(parseCodesign("/tmp/a.out: code object is not signed at all\n")),
    { signed: false, hardened: false });
  const adhoc = parseCodesign("Executable=/x\nIdentifier=x\nCodeDirectory v=20400 size=1 flags=0x2(adhoc) hashes=1\nSignature=adhoc\nTeamIdentifier=not set\n");
  assert.equal(adhoc.signed, true);
  assert.equal(adhoc.hardened, false);
  assert.equal(adhoc.teamId, null);
  assert.equal(parseCodesign("Runtime Version=14.0.0\n").hardened, null, "'runtime' outside the flags proves nothing");
  assert.equal(parseCodesign(null).signed, null);
});

test("isSipProtected", () => {
  assert.equal(isSipProtected("/System/Applications/Notes.app"), true);
  assert.equal(isSipProtected("/usr/bin/ls"), true);
  assert.equal(isSipProtected("/usr/local/bin/node"), false);
  assert.equal(isSipProtected("/Applications/Slack.app"), false);
  assert.equal(isSipProtected("/Applications/Safari.app/Contents/MacOS/Safari"), true);
  assert.equal(isSipProtected("/Applications/Safari Technology Preview.app"), false);
});

test("Windows process listing: user names only when asked, joined by pid", async () => {
  const { createHost } = await import("../../src/targets/host.js");
  const seen = [];
  const run = (file, args) => {
    seen.push(file);
    if (file === "powershell") return JSON.stringify([{ ProcessId: 5120, ParentProcessId: 4, ExecutablePath: "C:\\Chat\\Chat.exe", CommandLine: "\"C:\\Chat\\Chat.exe\"" }]);
    if (file === "tasklist") return '"Chat.exe","5120","Console","1","1 K","Running","PC\\Sam","0:00:01","Chat"\r\n';
    return null;
  };
  const host = createHost({ platform: "win32", run, user: { uid: "sam", name: "sam" } });
  const cheap = host.process.listProcesses();
  assert.deepEqual(seen, ["powershell"]);
  assert.equal(cheap[0].uid, null);
  const full = host.process.listProcesses({ owners: true });
  assert.equal(full[0].uid, "Sam");
  assert.equal(full[0].exe, "C:\\Chat\\Chat.exe");
});

test("Linux process listing reads ps and /proc/<pid>/exe", { skip: process.platform !== "linux" && "Linux only" }, async () => {
  const { createHost } = await import("../../src/targets/host.js");
  const rows = createHost().process.listProcesses();
  const me = rows.find(r => r.pid === process.pid);
  assert.ok(me, "this process is listed");
  assert.equal(me.uid, process.getuid());
  const { realpathSync } = await import("node:fs");
  assert.equal(me.exe, realpathSync(process.execPath));
});
