// The app's icon beside its name in the overlay. On macOS 26, Electron's
// app.getFileIcon gives every .app the blank placeholder, so Morse reads the
// bundle's own icon file (Info.plist names it) and converts it with sips.

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createAppIcon } from "../../app/app-icon.js";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
const blank = { isEmpty: () => false, toDataURL: () => "data:image/png;base64,PLACEHOLDER" };

function fake({ plist = { CFBundleIconFile: "Ghostty" }, sips = true, mtime = 1 } = {}) {
  const calls = [];
  const files = new Map();
  const deps = {
    platform: "darwin",
    tmpdir: "/tmp/x",
    getFileIcon: async (file) => { calls.push(["getFileIcon", file]); return blank; },
    run: async (cmd, args) => {
      calls.push([cmd, ...args]);
      if (cmd === "/usr/bin/plutil") { const v = plist[args[1]]; if (v == null) throw new Error("No value at that key path"); return `${v}\n`; }
      if (cmd === "/usr/bin/sips") { if (!sips) throw new Error("sips: unable to read"); files.set(args.at(-1), PNG); return ""; }
      throw new Error(`unexpected ${cmd}`);
    },
    stat: async () => ({ mtimeMs: mtime }),
    readFile: async (f) => { if (!files.has(f)) throw new Error("ENOENT"); return files.get(f); },
    rm: async (f) => { calls.push(["rm", f]); files.delete(f); },
  };
  return { deps, calls, files, set mtime(v) { mtime = v; } };
}

test("macOS: the bundle's own icon file, converted with sips, not the OS placeholder", async () => {
  const f = fake();
  const iconFor = createAppIcon(f.deps);
  const url = await iconFor({ name: "Ghostty", bundle: "/Applications/Ghostty.app" });
  assert.equal(url, `data:image/png;base64,${PNG.toString("base64")}`);
  assert.deepEqual(f.calls[0], ["/usr/bin/plutil", "-extract", "CFBundleIconFile", "raw", "-o", "-", "/Applications/Ghostty.app/Contents/Info.plist"]);
  const sips = f.calls.find((c) => c[0] === "/usr/bin/sips");
  assert.equal(sips.at(-3), "/Applications/Ghostty.app/Contents/Resources/Ghostty.icns", "a bare name gets .icns");
  assert.ok(!f.calls.some((c) => c[0] === "getFileIcon"), "the OS icon isn't asked for");
  assert.equal(f.files.size, 0, "the temporary PNG is removed");
});

test("macOS: CFBundleIconName when there's no CFBundleIconFile; a name with its extension is kept", async () => {
  const a = fake({ plist: { CFBundleIconName: "AppIcon" } });
  await createAppIcon(a.deps)({ bundle: "/Applications/Spotify.app/" });
  assert.equal(a.calls.find((c) => c[0] === "/usr/bin/sips").at(-3), "/Applications/Spotify.app/Contents/Resources/AppIcon.icns");
  const b = fake({ plist: { CFBundleIconFile: "Icon.icns" } });
  await createAppIcon(b.deps)({ bundle: "/Applications/Spotify.app" });
  assert.equal(b.calls.find((c) => c[0] === "/usr/bin/sips").at(-3), "/Applications/Spotify.app/Contents/Resources/Icon.icns");
});

test("macOS: an icon name can't reach outside the bundle's Resources folder", async () => {
  for (const evil of ["../../../../etc/passwd", "/etc/hosts", "..", "a/../../b.icns"]) {
    const f = fake({ plist: { CFBundleIconFile: evil } });
    await createAppIcon(f.deps)({ bundle: "/Applications/Evil.app" });
    const sips = f.calls.find((c) => c[0] === "/usr/bin/sips");
    if (sips) assert.ok(sips.at(-3).startsWith("/Applications/Evil.app/Contents/Resources/") && !sips.at(-3).includes(".."), `${evil} → ${sips.at(-3)}`);
  }
});

test("macOS: falls back to the OS icon when the bundle has none or sips fails; cached until Info.plist changes", async () => {
  const none = fake({ plist: {} });
  assert.equal(await createAppIcon(none.deps)({ bundle: "/Applications/Odd.app" }), blank.toDataURL());
  const broken = fake({ sips: false });
  assert.equal(await createAppIcon(broken.deps)({ bundle: "/Applications/Ghostty.app" }), blank.toDataURL());
  assert.ok(broken.calls.some((c) => c[0] === "rm"), "nothing left behind when sips fails");

  const f = fake();
  const iconFor = createAppIcon(f.deps);
  await iconFor({ bundle: "/Applications/Ghostty.app" });
  await iconFor({ bundle: "/Applications/Ghostty.app" });
  assert.equal(f.calls.filter((c) => c[0] === "/usr/bin/sips").length, 1, "the second open is cached");
  f.mtime = 2;
  await iconFor({ bundle: "/Applications/Ghostty.app" });
  assert.equal(f.calls.filter((c) => c[0] === "/usr/bin/sips").length, 2, "an updated app is read again");
});

test("Windows uses the OS icon of the executable; Linux has none; no file, no icon", async () => {
  const f = fake();
  assert.equal(await createAppIcon({ ...f.deps, platform: "win32" })({ exe: "C:\\\\Apps\\\\Notes.exe" }), blank.toDataURL());
  assert.ok(!f.calls.some((c) => c[0] === "/usr/bin/plutil"));
  assert.equal(await createAppIcon({ ...f.deps, platform: "linux" })({ exe: "/usr/bin/gedit" }), undefined);
  assert.equal(await createAppIcon(f.deps)({ name: "Mystery" }), undefined);
  const empty = { ...f.deps, getFileIcon: async () => ({ isEmpty: () => true, toDataURL: () => "x" }) };
  assert.equal(await createAppIcon({ ...empty, platform: "win32" })({ exe: "C:\\\\a.exe" }), undefined);
});

test("macOS for real: Ghostty's icon is a real picture, not the placeholder", { skip: process.platform !== "darwin" || !existsSync("/Applications/Ghostty.app") }, async () => {
  const url = await createAppIcon({ getFileIcon: async () => blank })({ bundle: "/Applications/Ghostty.app" });
  assert.match(url, /^data:image\/png;base64,/);
  assert.notEqual(url, blank.toDataURL());
  assert.ok(Buffer.from(url.split(",")[1], "base64").length > 1000, "a 64px icon, not an empty image");
});
