// Pure parser unit tests: binary headers, fuse wire, plist, .lnk, .desktop.
import { test } from "node:test";
import assert from "node:assert/strict";

import { classifyHeader, readFuseWire, FUSE_SENTINEL } from "../../src/targets/binary.js";
import { parsePlist, parseBinaryPlist, parsePlistBuffer } from "../../src/targets/plist.js";
import { parseLnk, processStartOf } from "../../src/targets/shortcut.js";
import { parseDesktopEntry, execProgram } from "../../src/targets/desktop.js";
import { elf, macho, pe, plistXml } from "./helpers.js";

test("classifyHeader: ELF x86_64 and arm64", () => {
  assert.deepEqual(classifyHeader(elf({ machine: 0x3e })), { format: "elf", arch: "x86_64", bits: 64, endian: "little" });
  assert.equal(classifyHeader(elf({ machine: 0xb7 })).arch, "arm64");
});

test("classifyHeader: Mach-O thin arm64 / x86_64 and fat", () => {
  assert.deepEqual(classifyHeader(macho({ cpu: 0x0100000c })), { format: "macho", arch: "arm64", bits: 64, endian: "little" });
  assert.equal(classifyHeader(macho({ cpu: 0x01000007 })).arch, "x86_64");
  const fat = Buffer.alloc(8); fat.writeUInt32BE(0xcafebabe, 0);
  assert.equal(classifyHeader(fat).arch, "universal");
});

test("classifyHeader: PE x86_64, managed flag irrelevant to header", () => {
  assert.deepEqual(classifyHeader(pe()), { format: "pe", arch: "x86_64", bits: 64, endian: "little" });
});

test("classifyHeader: junk → null", () => {
  assert.equal(classifyHeader(Buffer.from([1, 2, 3, 4])).format, null);
  assert.equal(classifyHeader(Buffer.alloc(2)).format, null);
});

test("readFuseWire: finds the sentinel and decodes states", () => {
  const wire = Buffer.concat([Buffer.from("xx"), FUSE_SENTINEL, Buffer.from([1, 4, 0x31, 0x30, 0x72, 0x31])]);
  const w = readFuseWire(wire);
  assert.equal(w.version, 1);
  assert.equal(w.fuses.RunAsNode, "enabled");
  assert.equal(w.fuses.EnableCookieEncryption, "disabled");
  assert.equal(w.fuses.EnableNodeOptionsEnvironmentVariable, "removed");
  assert.equal(readFuseWire(Buffer.from("no sentinel here")), null);
});

test("parsePlist: top-level dict only, nested dicts ignored", () => {
  const xml = `<plist><dict><key>CFBundleName</key><string>App</string>
    <key>Sub</key><dict><key>Inner</key><string>x</string></dict>
    <key>Flag</key><true/><key>N</key><integer>3</integer></dict></plist>`;
  const p = parsePlist(xml);
  assert.equal(p.CFBundleName, "App");
  assert.equal(p.Flag, true);
  assert.equal(p.N, 3);
  assert.equal(p.Inner, undefined);
});

test("parsePlistBuffer: dispatches XML vs binary", () => {
  assert.equal(parsePlistBuffer(Buffer.from(plistXml({ CFBundleName: "Z" }))).CFBundleName, "Z");
  assert.equal(parseBinaryPlist(Buffer.from("not bplist")), null);
});

test("parseLnk: rejects non-shortcuts", () => {
  assert.equal(parseLnk(Buffer.alloc(10)), null);
  assert.equal(parseLnk(null), null);
});

test("processStartOf: extracts the Squirrel target", () => {
  assert.equal(processStartOf('--processStart "Discord.exe"'), "Discord.exe");
  assert.equal(processStartOf("--processStart Slack.exe"), "Slack.exe");
  assert.equal(processStartOf("nothing"), null);
});

test("parseDesktopEntry + execProgram", () => {
  const e = parseDesktopEntry("[Desktop Entry]\nName=Obsidian\nExec=/opt/Obsidian/obsidian %U\nType=Application\n");
  assert.equal(e.Name, "Obsidian");
  assert.equal(execProgram(e.Exec), "/opt/Obsidian/obsidian");
  assert.equal(execProgram("env VAR=1 /usr/bin/app %F"), "/usr/bin/app");
});
