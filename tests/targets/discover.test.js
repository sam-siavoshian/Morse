// fromPid / frontmost / list / find against a simulated process table.
import { test } from "node:test";
import assert from "node:assert/strict";

import { fromPid, frontmost, list, find, windowed } from "../../src/targets/index.js";
import { groupPids, stableId, ownerOf, isSystemProcess } from "../../src/targets/discover.js";
import { parseLsappinfo } from "../../src/targets/host.js";
import { makeHost, elf, linuxElfApp, macElectronBundle, macNotesApp } from "./helpers.js";

const TUNES = "/Applications/Tunes.app";
const TUNES_EXE = `${TUNES}/Contents/MacOS/Tunes`;
const HELPER = `${TUNES}/Contents/Frameworks/Tunes Helper (Renderer).app/Contents/MacOS/Tunes Helper (Renderer)`;

test("groupPids: macOS helpers in the bundle join the app; a process that merely names the bundle doesn't", () => {
  const procs = [
    { pid: 300, ppid: 1, exe: TUNES_EXE, cmd: TUNES_EXE },
    { pid: 301, ppid: 300, exe: HELPER, cmd: `${HELPER} --type=renderer` },
    { pid: 400, ppid: 1, exe: "/usr/bin/codesign", cmd: `/usr/bin/codesign -dv ${TUNES}` },
    { pid: 401, ppid: 1, exe: "/Applications/Tunes.app.backup/x", cmd: "/Applications/Tunes.app.backup/x" },
  ];
  const host = makeHost({ platform: "darwin", procs });
  // Asked from the renderer: the main process still comes first.
  assert.deepEqual(groupPids(host, { pid: 301, exe: TUNES_EXE, bundle: TUNES, procs }), [300, 301]);
});

test("groupPids: one instance's process tree; a sibling binary and a second instance are not in it", () => {
  const W = "/opt/widget/widget";
  const procs = [
    { pid: 50, ppid: 1, exe: W, cmd: `${W} --profile=old` },           // an older, separate instance
    { pid: 51, ppid: 50, exe: W, cmd: `${W} --type=renderer` },
    { pid: 100, ppid: 1, exe: W, cmd: W },
    { pid: 101, ppid: 100, exe: W, cmd: `${W} --type=zygote` },
    { pid: 105, ppid: 101, exe: W, cmd: `${W} --type=renderer` },      // grandchild via the zygote
    { pid: 102, ppid: 100, exe: "/opt/widget/widget-updater", cmd: "/opt/widget/widget-updater" },
  ];
  const host = makeHost({ procs });
  assert.deepEqual(groupPids(host, { pid: 105, exe: W, bundle: null, procs }), [100, 101, 105]);
  assert.deepEqual(groupPids(host, { pid: 50, exe: W, bundle: null, procs }), [50, 51]);
});

test("fromPid assembles the TargetContext from the main process", () => {
  const procs = [
    { pid: 55, ppid: 1, exe: "/opt/widget/widget", cmd: "/opt/widget/widget" },
    { pid: 56, ppid: 55, exe: "/opt/widget/widget", cmd: "/opt/widget/widget --type=gpu-process" },
  ];
  const host = makeHost({ files: linuxElfApp(), procs, windows: { 55: { title: "Widget", bounds: { x: 0, y: 0, width: 640, height: 480 }, display: null } } });
  const ctx = fromPid(56, { host });
  assert.equal(ctx.pid, 55);
  assert.deepEqual(ctx.pids, [55, 56]);
  assert.deepEqual([ctx.kind, ctx.format, ctx.arch, ctx.platform], ["native", "elf", "x64", "linux"]);
  assert.deepEqual(ctx.owner, { uid: 501, isCurrentUser: true });
  assert.equal(ctx.window.title, "Widget");
  assert.equal(ctx.capabilities.native.ok, true);
  assert.equal(ctx.id, stableId({ exe: "/opt/widget/widget" }));
});

test("fromPid: bad pid, missing pid, unreadable executable", () => {
  const host = makeHost({ procs: [{ pid: 7, ppid: 1, exe: "", cmd: "[kworker/0:1]" }] });
  assert.match(fromPid(0, { host }).error, /positive integer/);
  assert.match(fromPid(99999, { host }).error, /no running process/);
  assert.match(fromPid(7, { host }).error, /couldn't read the executable/);
});

test("fromPid: another user's process is reported, and adapters stay available", () => {
  const host = makeHost({ files: linuxElfApp(), procs: [{ pid: 9, ppid: 1, uid: 0, exe: "/opt/widget/widget", cmd: "/opt/widget/widget" }] });
  const ctx = fromPid(9, { host });
  assert.deepEqual(ctx.owner, { uid: 0, isCurrentUser: false });
  assert.equal(ctx.capabilities.native.ok, true);
});

test("ownerOf compares uids, not user names; unknown stays unknown", () => {
  const host = makeHost({ uid: 1000 });
  assert.deepEqual(ownerOf(host, 1, { uid: 1000 }), { uid: 1000, isCurrentUser: true });
  assert.deepEqual(ownerOf(host, 1, { uid: 1001 }), { uid: 1001, isCurrentUser: false });
  assert.deepEqual(ownerOf(host, 12345, null), { uid: null, isCurrentUser: null });
  const win = makeHost({ platform: "win32", uid: "Sam" });
  assert.equal(ownerOf(win, 1, { uid: "sam" }).isCurrentUser, true, "Windows user names compare case-insensitively");
});

test("frontmost uses the focused window's pid and that exact window", () => {
  const win = { title: "Tunes — Queue", bounds: { x: 10, y: 20, width: 900, height: 700 }, display: null };
  const procs = [{ pid: 300, ppid: 1, exe: TUNES_EXE, cmd: TUNES_EXE }];
  const host = makeHost({ platform: "darwin", files: macElectronBundle(), procs, active: { pid: 300, window: win }, windows: { 300: { title: "other" } } });
  const ctx = frontmost({ host });
  assert.equal(ctx.name, "Tunes");
  assert.equal(ctx.window, win);
  assert.equal(ctx.kind, "electron");
});

test("frontmost with no focused window explains why", () => {
  const host = makeHost({ active: null });
  host.env.DISPLAY = undefined; host.env.WAYLAND_DISPLAY = "wayland-0";
  const r = frontmost({ host });
  assert.match(r.error, /in front/);
  assert.match(r.hint, /Wayland/);
});

test("list: one entry per app, helpers folded in, OS services dropped, /usr/lib apps kept", () => {
  const procs = [
    { pid: 10, ppid: 1, exe: "/usr/lib/firefox/firefox", cmd: "/usr/lib/firefox/firefox" },
    { pid: 11, ppid: 10, exe: "/usr/lib/firefox/firefox", cmd: "/usr/lib/firefox/firefox -contentproc --type=tab" },
    { pid: 12, ppid: 1, exe: "/usr/lib/systemd/systemd-journald", cmd: "/usr/lib/systemd/systemd-journald" },
    { pid: 13, ppid: 1, exe: "/usr/libexec/gvfsd", cmd: "/usr/libexec/gvfsd" },
    { pid: 14, ppid: 1, exe: "", cmd: "[kthreadd]" },
    { pid: 15, ppid: 1, exe: "/opt/widget/widget", cmd: "/opt/widget/widget" },
    { pid: 16, ppid: 1, exe: "/home/u/notes.txt", cmd: "/home/u/notes.txt" },
  ];
  const files = { "/usr/lib/firefox/firefox": elf(), "/usr/lib/systemd/systemd-journald": elf(), "/usr/libexec/gvfsd": elf(), ...linuxElfApp(), "/home/u/notes.txt": "hello" };
  const apps = list({ host: makeHost({ files, procs }) });
  assert.deepEqual(apps.map(a => [a.name, a.pids]), [["firefox", [10, 11]], ["widget", [15]]]);
});

test("list: two instances of one app are one entry holding both trees, oldest first", () => {
  const W = "/opt/widget/widget";
  const procs = [
    { pid: 300, ppid: 1, exe: W, cmd: `${W} --profile=b` },
    { pid: 301, ppid: 300, exe: W, cmd: `${W} --type=renderer` },
    { pid: 200, ppid: 1, exe: W, cmd: `${W} --profile=a` },
  ];
  const [app] = list({ host: makeHost({ files: linuxElfApp(), procs }) });
  assert.equal(app.pid, 200);
  assert.deepEqual(app.pids, [200, 300, 301]);
  assert.deepEqual(fromPid(301, { host: makeHost({ files: linuxElfApp(), procs }) }).pids, [300, 301], "fromPid keeps to one instance");
});

test("list on macOS: apps under /System/Applications count, system daemons don't", () => {
  const procs = [
    { pid: 20, ppid: 1, exe: "/System/Applications/Notes.app/Contents/MacOS/Notes", cmd: "/System/Applications/Notes.app/Contents/MacOS/Notes" },
    { pid: 21, ppid: 1, exe: "/System/Library/PrivateFrameworks/X.framework/Versions/A/xpcd", cmd: "xpcd" },
    { pid: 22, ppid: 1, exe: "/usr/libexec/logd", cmd: "/usr/libexec/logd" },
  ];
  const apps = list({ host: makeHost({ platform: "darwin", files: macNotesApp(), procs }) });
  assert.deepEqual(apps.map(a => a.name), ["Notes"]);
  assert.equal(isSystemProcess("/System/Library/CoreServices/Finder.app/Contents/MacOS/Finder", "darwin"), false);
});

test("isSystemProcess on Windows: services and windowless System32 plumbing drop; Notepad with a window stays", () => {
  const np = "C:\\Windows\\System32\\notepad.exe", svc = "C:\\Windows\\System32\\svchost.exe";
  assert.equal(isSystemProcess(np, "win32", { session: 1, windowed: true }), false, "an app in System32 with a window");
  assert.equal(isSystemProcess(svc, "win32", { session: 1, windowed: false }), true, "plumbing without one");
  assert.equal(isSystemProcess(svc, "win32"), true, "unknown: not listed");
  assert.equal(isSystemProcess("C:\\Program Files\\App\\app.exe", "win32", { session: 0 }), true, "session 0 is services");
  assert.equal(isSystemProcess("C:\\Program Files\\App\\app.exe", "win32", { session: 1 }), false);
});

test("find: by name (exact beats prefix), ambiguity, by path whether running or not", () => {
  const procs = [
    { pid: 30, ppid: 1, exe: "/opt/code/code", cmd: "/opt/code/code" },
    { pid: 31, ppid: 1, exe: "/opt/codec/codec", cmd: "/opt/codec/codec" },
    { pid: 32, ppid: 1, exe: "/opt/coder/coder", cmd: "/opt/coder/coder" },
  ];
  const files = { "/opt/code/code": elf(), "/opt/codec/codec": elf(), "/opt/coder/coder": elf(), "/opt/idle/idle": elf() };
  const host = makeHost({ files, procs });
  assert.equal(find("Code", { host }).pid, 30, "an exact name wins over prefixes");
  const amb = find("cod", { host });
  assert.match(amb.error, /matches 3/);
  assert.deepEqual(amb.candidates.sort(), ["code", "codec", "coder"]);
  assert.match(find("nonesuch", { host }).error, /no running app/);
  assert.equal(find("/opt/codec/codec", { host }).pid, 31, "a path to a running app gives the live context");
  const idle = find("/opt/idle/idle", { host });
  assert.deepEqual([idle.pid, idle.pids, idle.owner, idle.kind], [null, [], null, "native"]);
  assert.match(find("/opt/missing", { host }).error, /nothing at/);
});

test("find by bundle path on macOS when the app isn't running", () => {
  const host = makeHost({ platform: "darwin", files: macElectronBundle(), procs: [] });
  const c = find(TUNES, { host });
  assert.deepEqual([c.kind, c.pid, c.bundle], ["electron", null, TUNES]);
  assert.equal(c.id, "com.example.tunes");
});

test("windowed: only the apps with a window on screen, by any of their pids; every app when that can't be read", () => {
  const procs = [
    { pid: 10, ppid: 1, exe: "/usr/lib/firefox/firefox", cmd: "/usr/lib/firefox/firefox" },
    { pid: 11, ppid: 10, exe: "/usr/lib/firefox/firefox", cmd: "/usr/lib/firefox/firefox -contentproc" },
    { pid: 15, ppid: 1, exe: "/opt/widget/widget", cmd: "/opt/widget/widget" },
  ];
  const files = { "/usr/lib/firefox/firefox": elf(), ...linuxElfApp() };
  // wmctrl -lp: id, desktop, pid, host, title. Firefox's window belongs to its child process.
  const wm = "0x01 0 11 box Mozilla Firefox\n0x02 -1 0 box Desktop\n";
  const names = (run) => windowed({ host: makeHost({ files, procs, run }) }).map((a) => a.name);
  assert.deepEqual(names((f) => (f === "wmctrl" ? wm : null)), ["firefox"], "the widget has no window");
  // Only apps with a window are read and classified: a cold list of every program takes seconds.
  const host = makeHost({ files, procs, run: (f) => (f === "wmctrl" ? wm : null) });
  const read = [];
  for (const fn of ["read", "readRange", "stat"]) { const real = host[fn]; host[fn] = (p, ...rest) => { read.push(String(p)); return real(p, ...rest); }; }
  windowed({ host });
  assert.ok(read.some((p) => p.includes("firefox")));
  assert.ok(!read.some((p) => p.includes("/opt/widget")), `the widget was read: ${read.filter((p) => p.includes("widget"))}`);
  // No wmctrl: xdotool, one window at a time.
  assert.deepEqual(names((f, a) => (f === "xdotool" ? (a[0] === "search" ? "77\n" : a[1] === "77" ? "15\n" : null) : null)), ["widget"]);
  assert.deepEqual(names(() => null), ["firefox", "widget"], "nothing to ask: every app");
});

test("visiblePids reads each OS's own answer", () => {
  const ask = (platform, out) => makeHost({ platform, run: () => out }).process.visiblePids();
  assert.deepEqual([...ask("darwin", "412, 98, 7731\n")], [412, 98, 7731], "System Events: a comma list");
  assert.deepEqual([...ask("win32", "1200\r\n88\r\n")], [1200, 88], "PowerShell: one per line");
  assert.equal(ask("darwin", ""), null, "no answer: unknown, not none");
  assert.equal(ask("darwin", "execution error: not allowed"), null);
});

test("macOS: the apps with a window come from Launch Services (lsappinfo), System Events only when it has no answer", () => {
  const LSAPPINFO = [
    ' 1) "loginwindow" ASN:0x0-0x1001: ',
    '    bundle path="/System/Library/CoreServices/loginwindow.app"',
    '    pid = 607 token=[sess=100014 pid=607 uid:0,0,4294967295] type="UIElement" flavor=3 Version="3109.2.5"',
    ' 2) "sharingd" ASN:0x0-0xa00a: ',
    '    pid = 1005 token=[sess=100014 pid=1005] !signalled type="BackgroundOnly" flavor=2',
    ' 3) "Slack" ASN:0x0-0x1c01c: ',
    '    bundle path="/Applications/Slack.app"',
    '    pid = 4242 token=[sess=100014 pid=4242 uid:501,501,501] type="Foreground" flavor=3 Version="4.41"',
    ' 4) "Tailscale" ASN:0x0-0x2d02d: ',
    '    pid = 777 token=[sess=100014 pid=777] type="UIElement" flavor=3',
  ].join("\n");
  assert.deepEqual([...parseLsappinfo(LSAPPINFO)], [607, 4242, 777], "a Dock icon or a menu bar item; never a background-only one");
  assert.equal(parseLsappinfo(""), null);
  assert.equal(parseLsappinfo('pid = 9 type="BackgroundOnly"'), null, "none to switch to: unknown, not none");
  const asked = [];
  const visible = (answers) => makeHost({ platform: "darwin", run: (f, a) => { asked.push(f); return answers[f] ?? null; } }).process.visiblePids();
  assert.deepEqual([...visible({ "/usr/bin/lsappinfo": LSAPPINFO })], [607, 4242, 777]);
  assert.deepEqual(asked, ["/usr/bin/lsappinfo"], "one call, no System Events");
  asked.length = 0;
  assert.deepEqual([...visible({ osascript: "4242, 777" })], [4242, 777]);
  assert.deepEqual(asked, ["/usr/bin/lsappinfo", "osascript"], "lsappinfo had no answer: System Events");
});
