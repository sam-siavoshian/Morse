// Live Windows tests: Morse's Windows code paths against the real OS and apps
// that ship with it. Each runs only on Windows (CI: windows-latest) and skips
// elsewhere; on Windows a test skips only when the thing it needs isn't on the
// machine, and says so.
//
//   targets   classify / fromPid / list / frontmost on real processes: Notepad
//             (native, Authenticode-signed), a .NET program compiled here with
//             the .NET Framework's csc, Microsoft Edge
//   ui        UI Automation from PowerShell: Notepad's tree, setValue, type and
//             key (SendKeys, only once the window is really in front), a menu,
//             bounds, a capture; a WinForms button pressed and its result read
//   service   the named pipe: one per MORSE_HOME, single instance, a client call
//   web       Edge reached by the web adapter from its pid alone
import { home, tempDir } from "../helpers/home.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";

import { classify, fromPid, list, frontmost } from "../../src/targets/index.js";
import * as ax from "../../src/adapters/ui/ax.js";
import * as ui from "../../src/adapters/ui/index.js";
import * as web from "../../src/adapters/web/index.js";
import { paths, windowsPipe } from "../../src/shared/paths.js";
import { psArgs } from "../../src/shared/powershell.js";
import { probe } from "../../src/service/transport.js";
import { createService } from "../../src/service/service.js";
import { createSettings } from "../../src/service/settings.js";
import { createClient } from "../../src/service/client.js";
import { fakeComposition } from "../service/fakes.js";
import { waitFor, exec, processes, browserPid, note, sleep } from "./helpers.js";

const WIN = process.platform === "win32";
const skip = !WIN && "Windows only";
const ROOT = process.env.SystemRoot || "C:\\Windows";
const NOTEPAD = [path.join(ROOT, "System32", "notepad.exe"), path.join(ROOT, "notepad.exe")].find((p) => WIN && existsSync(p));
const CSC = [path.join(ROOT, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe"), path.join(ROOT, "Microsoft.NET", "Framework", "v4.0.30319", "csc.exe")].find((p) => WIN && existsSync(p));
const MSBUILD = [path.join(ROOT, "Microsoft.NET", "Framework64", "v4.0.30319", "MSBuild.exe"), path.join(ROOT, "Microsoft.NET", "Framework", "v4.0.30319", "MSBuild.exe")].find((p) => WIN && existsSync(p));
const EDGE = [process.env["ProgramFiles(x86)"], process.env.ProgramFiles].filter(Boolean)
  .map((d) => path.join(d, "Microsoft", "Edge", "Application", "msedge.exe")).find((p) => WIN && existsSync(p));

// Is a popup menu (window class #32768) showing?
const POPUP = `Add-Type 'using System;using System.Runtime.InteropServices;public class MorsePop{[DllImport("user32.dll")]public static extern IntPtr FindWindow(string c,string n);[DllImport("user32.dll")]public static extern bool IsWindowVisible(IntPtr h);}'
$h = [MorsePop]::FindWindow('#32768', $null); if ($h -ne [IntPtr]::Zero -and [MorsePop]::IsWindowVisible($h)) { 'open' } else { 'closed' }`;

const killTree = (pid) => exec("taskkill", ["/PID", String(pid), "/T", "/F"], { timeout: 10000 });

// A process of `exeName` with a main window, started after `since` (pids seen before).
async function windowedPid(exeName, before) {
  return waitFor(async () => {
    const out = await exec("powershell", ["-NoProfile", "-NonInteractive", "-Command",
      `Get-Process -Name '${exeName}' -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | ForEach-Object { $_.Id }`]);
    if (typeof out !== "string") return null;
    const pids = out.split(/\s+/).filter(Boolean).map(Number).filter((p) => !before.has(p));
    return pids[0] || null;
  }, 30000, 300);
}

async function treeOf(target, ready = () => true, t = null) {
  const tree = await waitFor(async () => { const r = await ax.readTree(target); return r.ok && ready(r.tree) ? r.tree : null; }, 30000, 500);
  if (!tree && t) {
    // What PowerShell itself said, so a failure in CI shows the cause.
    const raw = await exec("powershell", psArgs(ax.winUiaTreeScript(target.pid)), { timeout: 60000 });
    note(t, "UIA tree script", typeof raw === "string" ? raw.slice(0, 1500) : { error: raw.error, stderr: String(raw.stderr).slice(0, 1500), stdout: String(raw.stdout).slice(0, 500) });
  }
  return tree;
}

// performAction, and when the accessibility layer failed outright, what
// PowerShell itself said (so the CI log shows the cause).
async function act(t, target, action) {
  const r = await ax.performAction(target, action);
  if (r.unavailable) {
    const keys = action.kind === "type" || action.kind === "key" ? ax.sendKeysFor(action.kind, action.value) : undefined;
    const raw = await exec("powershell", psArgs(ax.winActScript(target.pid, { ...action, ...(keys != null && { keys }) })), { timeout: 60000 });
    note(t, `${action.kind} script`, typeof raw === "string" ? raw.slice(0, 1500) : { error: raw.error, stderr: String(raw.stderr).slice(0, 2000) });
  }
  return r;
}

// The text area: the largest editable control (the status bar's parts are editable-looking cells too).
const area = (n) => (n.bounds ? n.bounds.width * n.bounds.height : 0);
const editorOf = (tree) => ax.findNodes(tree, "", { limit: 500 }).filter((n) => /^(Edit|Document)$/.test(n.role) && n.actions.includes("Value")).sort((a, b) => area(b) - area(a))[0];
const textOf = async (target) => { const tree = await treeOf(target); return tree && editorOf(tree)?.value; };

// ---- targets ----------------------------------------------------------------

test("windows: classify Notepad: a signed native PE", { skip }, (t) => {
  if (!NOTEPAD) return t.skip("notepad.exe isn't on this Windows");
  const c = classify(NOTEPAD);
  note(t, "notepad", c);
  assert.equal(c.format, "pe");
  assert.equal(c.kind, "native");
  assert.match(c.arch, /^(x64|arm64|ia32)$/);
  assert.equal(c.signing.authenticode, "Valid", "Get-AuthenticodeSignature reads the catalog signature");
  assert.equal(c.signing.signed, true);
});

test("windows: classify a .NET Framework program (MSBuild.exe)", { skip }, (t) => {
  if (!MSBUILD) return t.skip("the .NET Framework's MSBuild.exe isn't on this Windows");
  const c = classify(MSBUILD);
  note(t, "MSBuild", { kind: c.kind, format: c.format, signing: c.signing });
  assert.equal(c.format, "pe");
  assert.equal(c.kind, "dotnet", "the CLR header marks it managed");
  assert.equal(c.signing.signed, true);
});

test("windows: the .NET Framework's csc.exe is a native program (the old compiler is C++), and says so", { skip }, (t) => {
  if (!CSC) return t.skip("csc.exe isn't on this Windows");
  const c = classify(CSC);
  assert.equal(c.format, "pe");
  assert.equal(c.kind, "native", "no CLR header: not mistaken for .NET by its folder");
});

// ---- Notepad, through UI Automation -------------------------------------------

test("windows: Notepad: fromPid, the UIA tree, setValue, type, key, a menu, bounds, capture, frontmost", { skip }, async (t) => {
  if (!NOTEPAD) return t.skip("notepad.exe isn't on this Windows");
  const before = new Set(processes().filter((p) => /notepad\.exe$/i.test(p.exe)).map((p) => p.pid));
  const child = spawn(NOTEPAD, [], { stdio: "ignore", detached: false });
  t.after(() => killTree(child.pid));
  const pid = await windowedPid("notepad", before);
  assert.ok(pid, "Notepad opened a window");
  if (pid !== child.pid) { note(t, "notepad launcher", `started ${child.pid}, the window belongs to ${pid}`); t.after(() => killTree(pid)); }

  const target = fromPid(pid);
  assert.equal(target.error, undefined, target.error);
  note(t, "target", { name: target.name, exe: target.exe, kind: target.kind, owner: target.owner, capabilities: Object.keys(target.capabilities || {}) });
  assert.match(target.exe, /notepad\.exe$/i);
  assert.equal(target.platform, "win32");
  assert.equal(target.owner.isCurrentUser, true, "tasklist names this user as the owner");
  assert.ok(list().some((a) => a.pids.includes(pid)), "list() shows Notepad");

  const tree = await treeOf(target, (tr) => !!editorOf(tr), t);
  assert.ok(tree, "UI Automation read Notepad's window");
  note(t, "roles", [...new Set(ax.findNodes(tree, "").map((n) => n.role))]);
  assert.equal(tree.role, "Window");
  assert.ok(tree.states.includes("showing"));
  const edit = editorOf(tree);
  note(t, "nodes", ax.findNodes(tree, "", { limit: 80 }).map((n) => [n.path.join("."), n.role, n.name.slice(0, 30), n.actions.join("+"), n.bounds && n.bounds.width + "x" + n.bounds.height]));
  note(t, "editor", { role: edit.role, name: edit.name, path: edit.path, actions: edit.actions, value: edit.value });

  // setValue, read back through the tree
  assert.deepEqual(await act(t, target, { kind: "setValue", path: edit.path, value: "Hello from Morse", expect: { role: edit.role, name: edit.name } }), { ok: true });
  assert.equal(await waitFor(async () => ((await textOf(target)) === "Hello from Morse" ? true : null), 10000), true, "the value set is the value read");

  // a control that moved: refused, nothing pressed
  const moved = await act(t, target, { kind: "setValue", path: edit.path, value: "x", expect: { role: edit.role, name: "Not this one" } });
  assert.equal(moved.ok, false);
  assert.match(moved.reason, /changed/);

  // type and key: keystrokes, only once Notepad is really in front
  const typed = await act(t, target, { kind: "type", path: edit.path, value: " +typed (1)" });
  note(t, "type", typed);
  if (typed.ok) {
    assert.match(await waitFor(async () => { const v = await textOf(target); return v && v.includes("+typed (1)") ? v : null; }, 10000) || "", /\+typed \(1\)/, "SendKeys characters arrive literally, braces escaped");
    const front = frontmost();
    note(t, "frontmost", { pid: front.pid, name: front.name, error: front.error });
    assert.equal(front.pid, pid, "frontmost() follows the foreground window");
    assert.deepEqual(await act(t, target, { kind: "key", value: "ctrl+a" }), { ok: true });
    assert.deepEqual(await act(t, target, { kind: "type", value: "replaced" }), { ok: true });
    assert.equal(await waitFor(async () => ((await textOf(target)) === "replaced" ? true : null), 10000), true, "ctrl+a then typing replaced the text");
  } else {
    assert.match(typed.reason, /front/, "the only acceptable refusal: the window couldn't be brought to the front");
    t.diagnostic("SKIPPED type/key: Windows wouldn't give Notepad the foreground here: " + typed.reason);
  }

  // a menu: press opens it. The open menu is a popup window of its own (class
  // #32768), checked here with Windows' own FindWindow, not through Morse.
  const now = await treeOf(target);
  const menus = ax.findNodes(now, "", { role: "MenuItem" });
  note(t, "menu items", menus.map((n) => n.name));
  const menu = menus.find((n) => /^(File|Edit)$/.test(n.name));
  assert.ok(menu, "Notepad's menu bar is in the tree");
  const popupOpen = async () => /open/.test(String(await exec("powershell", psArgs(POPUP))));
  assert.equal(await popupOpen(), false, "no menu is open yet");
  assert.deepEqual(await act(t, target, { kind: "press", path: menu.path, expect: { role: "MenuItem", name: menu.name } }), { ok: true }, "the menu pressed");
  assert.equal(await waitFor(popupOpen, 8000), true, `the ${menu.name} menu opened`);
  if (typed.ok) {
    await act(t, target, { kind: "key", value: "Escape Escape" });
    assert.equal(await waitFor(async () => !(await popupOpen()), 8000), true, "Escape closed it");
  }

  const b = await ax.windowBounds(target);
  assert.equal(b.ok, true, b.reason);
  assert.ok(b.bounds.width > 100 && b.bounds.height > 100, JSON.stringify(b.bounds));
  const shot = await ax.captureWindow(target);
  assert.equal(shot.mime, "image/png", shot.reason);
  assert.equal(Buffer.from(shot.base64, "base64").subarray(1, 4).toString(), "PNG");

  // the adapter API over the same window
  const s = await ui.attach(target);
  try {
    const found = await s.inspect({ what: "find", text: menu.name, role: "MenuItem" });
    assert.equal(found.ok, true, found.reason);
    assert.equal(found.source, "win-uia");
    assert.ok(found.matches.some((m) => m.name === menu.name), JSON.stringify(found).slice(0, 300));
    const bounds = await s.inspect({ what: "bounds" });
    assert.ok(bounds.bounds?.width > 100, JSON.stringify(bounds));
  } finally { await s.detach(); }
});

// ---- a .NET WinForms program ----------------------------------------------------

const WINFORMS = `using System; using System.Windows.Forms;
class Probe { [STAThread] static void Main() {
  var f = new Form(); f.Text = "Morse Probe"; f.Width = 420; f.Height = 200;
  var tb = new TextBox(); tb.Left = 10; tb.Top = 10; tb.Width = 200; tb.AccessibleName = "Item";
  var lbl = new Label(); lbl.Left = 10; lbl.Top = 80; lbl.Width = 380; lbl.Text = "nothing yet";
  var b = new Button(); b.Text = "Apply"; b.Left = 230; b.Top = 10;
  b.Click += delegate { lbl.Text = "applied: " + tb.Text; };
  f.Controls.Add(tb); f.Controls.Add(b); f.Controls.Add(lbl); Application.Run(f); } }`;

test("windows: a .NET WinForms program: classify the running process, fill and press through UIA", { skip }, async (t) => {
  if (!CSC) return t.skip("the .NET Framework compiler (csc.exe) isn't on this Windows");
  const dir = tempDir("morse-winforms-");
  const src = path.join(dir, "probe.cs"), exe = path.join(dir, "MorseProbe.exe");
  writeFileSync(src, WINFORMS);
  const built = await exec(CSC, ["/nologo", "/target:winexe", `/out:${exe}`, "/r:System.Windows.Forms.dll", "/r:System.Drawing.dll", src]);
  assert.equal(typeof built, "string", "csc compiled the probe: " + JSON.stringify(built));
  const child = spawn(exe, [], { stdio: "ignore" });
  t.after(() => killTree(child.pid));
  assert.ok(await windowedPid("MorseProbe", new Set()), "the WinForms window opened");

  const target = fromPid(child.pid);
  assert.equal(target.error, undefined, target.error);
  assert.equal(target.kind, "dotnet", "a running managed program classifies as .NET");
  assert.equal(target.signing.signed, false, "built here, unsigned: " + JSON.stringify(target.signing));
  assert.equal(target.owner.isCurrentUser, true);

  const tree = await treeOf(target, (tr) => ax.findNodes(tr, "Apply", { role: "Button" }).length > 0, t);
  assert.ok(tree, "the form's controls are in the tree");
  const box = ax.findNodes(tree, "Item", { role: "Edit" })[0];
  const button = ax.findNodes(tree, "Apply", { role: "Button" })[0];
  assert.ok(box && button, JSON.stringify(ax.findNodes(tree, "").map((n) => [n.role, n.name])));
  assert.deepEqual(await act(t, target, { kind: "setValue", path: box.path, value: "tea {x} (100%)" }), { ok: true });
  assert.deepEqual(await act(t, target, { kind: "press", path: button.path, expect: { role: "Button", name: "Apply" } }), { ok: true });
  const label = await waitFor(async () => { const r = await ax.readTree(target); return r.ok && ax.findNodes(r.tree, "applied: tea {x} (100%)")[0]; }, 10000);
  if (!label) { const r = await ax.readTree(target); note(t, "form after press", r.ok ? ax.findNodes(r.tree, "").map((n) => [n.role, n.name, n.value]) : r); }
  assert.ok(label, "pressing Apply ran the program's own handler, and its label reads back");
});

// ---- the service's named pipe ------------------------------------------------------

test("windows: the service listens on a named pipe of its own, one instance per Morse home", { skip }, async (t) => {
  assert.match(paths.socket, /^\\\\\.\\pipe\\morse-service-[0-9a-f]{16}$/);
  assert.equal(paths.socket, windowsPipe(home), "the pipe is named for this MORSE_HOME");
  assert.notEqual(windowsPipe(home), windowsPipe(home + "-other"), "another home, another pipe");
  const dir = tempDir("morse-pipe-");
  const settings = createSettings({ file: path.join(dir, "settings.json") });
  const service = await createService({ composition: fakeComposition({ dir }), socketPath: paths.socket, workRoot: path.join(dir, "work"), settings, watchInterval: 60_000 });
  await service.start();
  t.after(() => service.stop().catch(() => {}));
  assert.equal(await probe(paths.socket), true, "something answers on the pipe");
  const client = createClient({ socketPath: paths.socket });
  await client.open();
  const status = await client.call("status");
  note(t, "status", Object.keys(status || {}));
  assert.ok(status && typeof status === "object");
  client.close();

  // a second daemon for the same home refuses to start
  const second = await createService({ composition: fakeComposition({ dir }), socketPath: paths.socket, workRoot: path.join(dir, "work2"), settings, watchInterval: 60_000 });
  await assert.rejects(second.start(), (e) => e.code === "ALREADY_RUNNING");
  await service.stop();
  assert.equal(await probe(paths.socket), false, "the pipe is gone once the service stops");
});

// ---- Edge, through the web adapter ---------------------------------------------------

test("windows: Microsoft Edge: classified as a browser, reached by the web adapter from its pid", { skip }, async (t) => {
  if (!EDGE) return t.skip("Microsoft Edge isn't installed");
  const server = http.createServer((_q, s) => { s.writeHead(200, { "content-type": "text/html" }); s.end("<!doctype html><title>Edge page</title><h1 id=h>Hi Edge</h1>"); });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}/`;
  const port = 9500 + Math.floor(Math.random() * 400);
  const profile = tempDir("morse-edge-");
  const child = spawn(EDGE, [`--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "--disable-features=msEdgeOnRampFRE", url], { stdio: "ignore" });
  t.after(async () => { await killTree(child.pid); await sleep(500); });
  const pid = await waitFor(() => browserPid(port), 30000, 300);
  assert.ok(pid, "Edge's browser process is in the process table with its port");

  const target = fromPid(pid);
  assert.equal(target.error, undefined, target.error);
  note(t, "edge", { name: target.name, kind: target.kind, signing: target.signing, pids: target.pids.length });
  assert.equal(target.kind, "browser");
  assert.equal(target.signing.signed, true);
  const pr = await waitFor(async () => { const r = await web.probe(target); return r.ok ? r : null; }, 20000, 500);
  assert.ok(pr, "the web adapter found Edge's endpoint");
  const s = await web.attach(target);
  try {
    const h = await waitFor(async () => (await s.inspect({ selector: "#h", fields: ["text"] })).elements?.[0]?.text, 15000, 300);
    assert.equal(h, "Hi Edge");
    const css = await s.apply({ kind: "web", css: "#h{visibility:hidden}" });
    assert.equal((await s.inspect({ what: "computed", selector: "#h", props: ["visibility"] })).computed.visibility, "hidden");
    await s.revert(css.handle);
    assert.equal((await s.inspect({ what: "computed", selector: "#h", props: ["visibility"] })).computed.visibility, "visible");
  } finally { await s.detach().catch(() => {}); }
});
