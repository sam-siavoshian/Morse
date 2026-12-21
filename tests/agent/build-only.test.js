// Morse builds a request as code it puts in the running program; it never
// delivers one through the app's own settings, themes, extensions or flags
// (src/agent/build-only.js). Seen for real: asked for a glass look in a
// browser, an agent went to the browser's settings, wrote a theme as an
// extension and loaded it. These tests hold the doors shut, in the checks
// themselves, in the tools that call them, and at the end of a run.
import { tempDir } from "../helpers/home.js"; // FIRST: sets MORSE_HOME
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import os from "node:os";
import { existsSync, promises as fs } from "node:fs";
import {
  refuseUrl, refuseCode, refuseCommand, refuseFile, refuseParts, appDataRoots,
  watchDelivery, undelivered, DELIVERY_NUDGE, BUILD_INSTEAD, contentOnly, OWN_PAGES_NOTE,
} from "../../src/agent/build-only.js";
import { createToolHandlers, ToolError } from "../../src/agent/bridge.js";
import { runToolLoop, fileHandlers } from "../../src/agent/runners/loop.js";

// ---- the checks ------------------------------------------------------------------

test("a store for extensions and themes, and the program's own extension and flag pages, are not opened", () => {
  for (const url of [
    "https://chromewebstore.google.com/category/themes",
    "https://chrome.google.com/webstore/detail/some-theme/abcdefgh",
    "https://addons.mozilla.org/en-US/firefox/themes/",
    "https://microsoftedge.microsoft.com/addons/category/Edge-Themes",
    "https://marketplace.visualstudio.com/items?itemName=some.theme",
    "chrome://extensions", "brave://extensions/?id=abc", "edge://flags", "chrome://flags/#some-flag", "about:addons", "about:config",
  ]) {
    const r = refuseUrl(url);
    assert.ok(r, `${url} is refused`);
    assert.ok(r.includes(BUILD_INSTEAD), "the refusal says what to do instead");
  }
  // The app's own pages stay open: Morse reads them and adds to them.
  for (const url of ["brave://settings/appearance", "chrome://settings", "chrome://newtab", "https://example.com/webstore", "https://google.com/search?q=chrome+web+store", "about:blank", "", null]) {
    assert.equal(refuseUrl(url), null, `${url} is allowed`);
  }
});

test("page code that installs an extension or a theme, or writes the program's settings, is refused; reading them is not", () => {
  for (const code of [
    "chrome.developerPrivate.loadUnpacked({ failQuietly: true })",
    "await chrome.developerPrivate.installDroppedFile()",
    "chrome.management.setEnabled(id, true)",
    "chrome.webstorePrivate.beginInstallWithManifest3(details, cb)",
    "chrome.settingsPrivate.setPref('brave.new_tab_page.show_background_image', false)",
    "browser.theme.update({ colors: { frame: '#000' } })",
    "chrome.send('useDefaultTheme')",
    'chrome . send ( "installThemeFromFile", [p] )',
    "AddonManager.installTemporaryAddon(file)",
    "Services.prefs.setBoolPref('browser.tabs.inTitlebar', true)",
  ]) assert.ok(refuseCode(code), code);
  for (const code of [
    "chrome.settingsPrivate.getAllPrefs()",
    "chrome.settingsPrivate.getPref('brave.tabs.vertical')",
    "chrome.management.getAll()",
    "document.querySelector('settings-ui').shadowRoot.querySelectorAll('settings-toggle-button').length",
    "getComputedStyle(document.body).backdropFilter",
    "",
  ]) assert.equal(refuseCode(code), null, code);
});

test("a command that loads or builds an extension, or writes an app's settings store, is refused", () => {
  for (const cmd of [
    "'/Applications/Brave Browser.app/Contents/MacOS/Brave Browser' --load-extension=/tmp/glass-theme",
    "code --install-extension some.theme",
    "chromium --pack-extension=./glass",
    "web-ext run --source-dir ./glass",
    "defaults write com.brave.Browser AppleInterfaceStyle Dark",
    "/usr/libexec/PlistBuddy -c 'Set :Theme glass' ~/Library/Preferences/com.app.plist",
    "gsettings set org.gnome.desktop.interface gtk-theme Glass",
    "dconf write /org/app/theme \"'glass'\"",
    "reg add HKCU\\Software\\App /v Theme /d glass /f",
    "Set-ItemProperty -Path HKCU:\\Software\\App -Name Theme -Value glass",
  ]) {
    const r = refuseCommand(cmd);
    assert.ok(r, cmd);
    assert.ok(r.includes(BUILD_INSTEAD));
  }
  for (const cmd of ["ls -la", "defaults read com.brave.Browser", "gsettings get org.gnome.desktop.interface gtk-theme", "ffmpeg -i in.wav out.mp3", "reg query HKCU\\Software\\App", "node build.mjs", ""]) {
    assert.equal(refuseCommand(cmd), null, cmd);
  }
});

test("an extension's manifest is never written, and nothing is written into a program's own settings and data", () => {
  const home = "/Users/sam";
  const manifest = JSON.stringify({ manifest_version: 3, name: "Glass", version: "1", theme: { colors: { frame: [0, 0, 0] } } });
  // What the file is: refused wherever it goes, the workspace included.
  assert.ok(refuseFile("/Users/sam/.morse/work/s1/glass/manifest.json", manifest, { home, platform: "darwin", outside: false }));
  assert.ok(refuseFile("/tmp/glass/manifest.json", manifest, { home, platform: "darwin" }));
  assert.ok(refuseFile("/tmp/ext/package.json", '{"name":"x","engines":{"vscode":"^1.90.0"},"contributes":{"themes":[]}}', { home, platform: "darwin" }));
  // A web app's manifest and a feature's package.json are not extensions.
  assert.equal(refuseFile("/tmp/site/manifest.json", '{"name":"Daybook","start_url":"/"}', { home, platform: "darwin" }), null);
  assert.equal(refuseFile("/Users/sam/.morse/work/s1/notes/package.json", '{"dependencies":{"zod":"^3.23.0"}}', { home, platform: "darwin", outside: false }), null);

  // Where it goes: a program's own settings and data, on each OS.
  for (const [platform, h, file] of [
    ["darwin", "/Users/sam", "/Users/sam/Library/Application Support/BraveSoftware/Brave-Browser/Default/Preferences"],
    ["darwin", "/Users/sam", "/Users/sam/Library/Preferences/com.spotify.client.plist"],
    ["linux", "/home/sam", "/home/sam/.config/chromium/Default/Preferences"],
    ["linux", "/home/sam", "/home/sam/.config/Code/User/settings.json"],
    ["win32", "C:\\Users\\sam", "C:\\Users\\sam\\AppData\\Roaming\\Spotify\\prefs"],
    ["win32", "C:\\Users\\sam", "c:\\users\\sam\\appdata\\local\\BraveSoftware\\Brave-Browser\\User Data\\Local State"],
  ]) {
    const r = refuseFile(file, "{}", { home: h, platform, env: {} });
    assert.ok(r, `${file} is refused`);
    assert.match(r, /keeps its own settings and data/);
    assert.match(r, /ctx\.db, ctx\.kv, ctx\.blob/, "says where a feature's own data goes");
  }
  // The person's own files, and the workspace, are not that.
  assert.equal(refuseFile("/Users/sam/Documents/export.csv", "a,b", { home, platform: "darwin" }), null);
  assert.equal(refuseFile("/home/sam/Music/list.m3u", "x", { home: "/home/sam", platform: "linux", env: {} }), null);
  assert.equal(refuseFile("/home/sam/.config/app/x.json", "{}", { home: "/home/sam", platform: "linux", env: {}, outside: false }), null, "only asked about files outside the workspace");
  // Windows keeps the temp folder inside AppData\Local: a file there is not an app's settings.
  const win = { home: "C:\\Users\\sam", platform: "win32" };
  assert.equal(refuseFile("C:\\Users\\sam\\AppData\\Local\\Temp\\morse-x\\note.txt", "x", { ...win, env: {} }), null, "the default temp folder");
  assert.equal(refuseFile("D:\\tmp\\note.txt", "x", { ...win, env: { TEMP: "D:\\tmp" } }), null, "a TEMP set elsewhere");
  assert.ok(refuseFile("C:\\Users\\sam\\AppData\\Local\\Slack\\storage\\x.json", "{}", { ...win, env: {} }), "the rest of AppData\\Local still is");
  assert.ok(refuseFile("C:\\Users\\sam\\AppData\\Local\\Temporary Apps\\x.json", "{}", { ...win, env: {} }), "a folder whose name only starts with Temp still is");
  assert.ok(appDataRoots({ home: "/home/sam", platform: "linux", env: { XDG_CONFIG_HOME: "/cfg" } }).includes("/cfg"));
});

test("a mod part's code is checked the same way", () => {
  assert.ok(refuseParts([{ kind: "web", css: "body{}", js: "chrome.settingsPrivate.setPref('a', 1)" }]));
  assert.ok(refuseParts([{ kind: "ui", overlay: { mode: "web", html: "<b>x</b>", js: "chrome.management.setEnabled('id', true)" } }]));
  assert.ok(refuseParts([{ kind: "os", surface: "scripting", verb: "run", args: { script: "do shell script \"defaults write com.app Theme glass\"" } }]));
  assert.equal(refuseParts([
    { kind: "web", where: { url: "brave://settings*" }, deep: true, css: ".glass{backdrop-filter:blur(18px)}", js: "morse.watch('settings-ui', (el) => el.classList.add('glass'));" },
    { kind: "native", target: { kind: "export", symbol: "gtk_widget_show" }, action: { kind: "observe", onEnter: "emit({ hit: 1 })" } },
    { kind: "backend", feature: "glass" },
  ]), null);
  assert.equal(refuseParts(null), null);
});

// ---- the tools ---------------------------------------------------------------------

function deps(over = {}) {
  const calls = [];
  const workspace = tempDir("morse-build-only-");
  return {
    calls, workspace,
    deps: {
      workspace, target: { name: "Brave Browser", kind: "browser" },
      approveHost: async () => true,
      host: { run: async (c) => { calls.push(["run", c.command]); return { exitCode: 0, stdout: "", stderr: "" }; }, write: async (p) => { calls.push(["write", p]); } },
      sessions: {
        web: {
          inspect: async (q) => { calls.push(["inspect", q]); return { ok: true }; },
          eval: async (e) => { calls.push(["eval", e]); return { value: 1 }; },
          program: async (a) => { calls.push(["program", a]); return { page: "p1", handle: { id: "h1" } }; },
        },
      },
      mods: { preview: async (parts) => { calls.push(["preview", parts]); return { handle: "p1" }; } },
      ...over,
    },
  };
}
const refused = (p) => assert.rejects(p, (e) => e instanceof ToolError && e.message.includes(BUILD_INSTEAD));

test("the tools refuse the app's own settings, themes and extensions, and nothing reaches the app", async () => {
  const { deps: d, calls, workspace } = deps();
  const h = createToolHandlers(d);
  await refused(h.web_open({ url: "https://chromewebstore.google.com/category/themes" }));
  await refused(h.web_open({ url: "brave://extensions" }));
  await refused(h.web_program({ action: "navigate", url: "https://addons.mozilla.org/firefox/themes/" }));
  await refused(h.web_eval({ expression: "chrome.developerPrivate.loadUnpacked()" }));
  await refused(h.web_eval({ page: "brave://settings*", expression: "chrome.settingsPrivate.setPref('x', true)" }));
  await refused(h.mod_preview({ parts: [{ kind: "web", js: "chrome.management.setEnabled('abc', true)" }] }));
  await refused(h.host_run({ command: "brave-browser --load-extension=/tmp/glass" }));
  await refused(h.host_run({ command: "defaults write com.brave.Browser Theme glass" }));
  const manifest = JSON.stringify({ manifest_version: 3, name: "Glass", version: "1", theme: {} });
  await refused(h.host_write({ path: path.join(os.tmpdir(), "glass-theme", "manifest.json"), content: manifest }));
  await refused(h.host_write({ path: path.join(workspace, "glass", "manifest.json"), content: manifest }));
  const settings = path.join(appDataRoots()[0], "SomeApp", "Preferences");
  await refused(h.host_write({ path: settings, content: "{}" }));
  assert.equal(existsSync(settings), false);
  assert.deepEqual(calls, [], "none of it reached the app, the shell or the disk");

  // What building needs still works: the app's own pages are opened, read and added to.
  await h.web_open({ url: "brave://settings/appearance" });
  await h.web_eval({ expression: "document.querySelectorAll('settings-toggle-button').length" });
  await h.web_program({ action: "navigate", page: "p1", url: "brave://newtab" });
  await h.mod_preview({ parts: [{ kind: "web", where: { url: "brave://*" }, deep: true, css: ":host,body{backdrop-filter:blur(18px)}" }] });
  await h.host_run({ command: "ls" });
  assert.deepEqual(calls.map((c) => c[0]).filter((c) => c !== "inspect"), ["program", "eval", "program", "preview", "run"]);
});

// ---- the app, not what it shows ----------------------------------------------------
// Seen for real after the doors were shut: asked to make the browser's UI glass,
// an agent restyled the website open in the tab and called it done.

const SITE = { id: "t1", kind: "page", url: "https://daybook.example/" };
const SETTINGS = { id: "t2", kind: "internal", url: "chrome://settings/" };
const browser = (over = {}) => ({ kind: "browser", name: "Brave Browser", pages: [SITE, SETTINGS], current: "t1", ...over });

test("contentOnly: in a browser, parts that only change a website are not a change to the browser", () => {
  const css = "main{backdrop-filter:blur(18px)}";
  for (const where of [undefined, { url: "https://daybook.example/*" }, { url: ["http://127.0.0.1:4000/", "https://a.example/*"] }, { page: "t1" }, "https://daybook.example/*", { url: "*.example.com/*" }]) {
    const note = contentOnly([{ kind: "web", where, css }, { kind: "backend", feature: "glass" }], browser());
    assert.match(note, /a website shown in Brave Browser, not Brave Browser itself/, JSON.stringify(where));
    assert.match(note, /chrome:\/\/\*/);
    assert.match(note, /native/);
    assert.match(note, /If the request was about this website, ignore this note/);
  }
  // Parts that reach the browser's own pages, or its own code, are the browser.
  for (const where of [{ all: true }, { window: 7 }, { url: "chrome://*" }, { url: ["https://a.example/*", "brave://settings*"] }, { page: "t2" }, { page: "chrome://settings*" }, { url: "*" }]) {
    assert.equal(contentOnly([{ kind: "web", where, css }], browser()), null, JSON.stringify(where));
  }
  assert.equal(contentOnly([{ kind: "web", css }], browser({ current: "t2" })), null, "the current page is one of the browser's own");
  assert.equal(contentOnly([{ kind: "web", css }, { kind: "native", target: {}, action: {} }], browser()), null);
  assert.equal(contentOnly([{ kind: "web", css }, { kind: "ui", overlay: {} }], browser()), null);
  // In any other app its pages are the app.
  assert.equal(contentOnly([{ kind: "web", css }], browser({ kind: "electron" })), null);
  assert.equal(contentOnly([{ kind: "backend", feature: "x" }], browser()), null);
});

test("in a browser, web_pages and mod_preview say what the browser's own interface is", async () => {
  const list = { current: "t1", pages: [SITE], windows: [] };
  const web = (calls) => ({
    inspect: async (q) => { calls.push(["inspect", q]); return q.what === "pages" ? list : { ok: true }; },
  });
  const a = deps(); a.deps.sessions.web = web(a.calls);
  const h = createToolHandlers(a.deps);
  const pages = await h.web_pages();
  assert.deepEqual(pages.pages, [SITE]);
  assert.equal(pages.note, OWN_PAGES_NOTE);
  assert.match(OWN_PAGES_NOTE, /whether or not one is open/);
  assert.match(OWN_PAGES_NOTE, /chrome:\/\/\*/);
  assert.match(OWN_PAGES_NOTE, /native_find_function/);

  const site = await h.mod_preview({ parts: [{ kind: "web", where: { url: "https://daybook.example/*" }, css: "main{backdrop-filter:blur(18px)}" }] });
  assert.match(site.reach, /not Brave Browser itself/);
  const own = await h.mod_preview({ parts: [{ kind: "web", where: { url: "chrome://*" }, deep: true, css: ":host{backdrop-filter:blur(18px)}" }] });
  assert.equal(own.reach, undefined);

  // An app that is not a browser: its pages are the app, and nothing is added.
  const b = deps({ target: { name: "Spotify", kind: "electron" } }); b.deps.sessions.web = web(b.calls);
  const e = createToolHandlers(b.deps);
  assert.equal((await e.web_pages()).note, undefined);
  assert.equal((await e.mod_preview({ parts: [{ kind: "web", css: "main{color:red}" }] })).reach, undefined);
});

test("the workspace file tools don't write an extension's manifest either", async () => {
  const ws = tempDir("morse-build-only-ws-");
  const f = fileHandlers(ws);
  const manifest = JSON.stringify({ manifest_version: 3, name: "Glass", version: "1", theme: {} });
  await refused(f.workspace_write({ path: "glass/manifest.json", content: manifest }));
  assert.equal(existsSync(path.join(ws, "glass", "manifest.json")), false);
  // A file that becomes one through an edit is caught too, and left as it was.
  await f.workspace_write({ path: "glass/manifest.json", content: '{ "name": "Glass" }' });
  await refused(f.workspace_edit({ path: "glass/manifest.json", edits: [{ old: '"name": "Glass"', new: '"manifest_version": 3, "name": "Glass"' }] }));
  assert.equal(await fs.readFile(path.join(ws, "glass", "manifest.json"), "utf8"), '{ "name": "Glass" }');
  // A feature's own files are written as before.
  const w = await f.workspace_write({ path: "glass/feature.json", content: '{"id":"glass","title":"Glass","handler":"handler.js","routes":[]}' });
  assert.equal(w.written, "glass/feature.json");
});

// ---- how a run delivered -----------------------------------------------------------

test("watchDelivery notes a preview and what acted on the app; reading acts on nothing", async () => {
  const ok = async () => ({ ok: true });
  const { handlers, state } = watchDelivery({ mod_preview: ok, mod_revert: ok, ui_act: ok, ui_tree: ok, web_eval: ok, web_inspect: ok, web_program: ok, host_run: ok, os_act: ok });
  await handlers.ui_tree({});
  await handlers.web_inspect({});
  await handlers.ui_act({ kind: "focus", path: [0] });
  await handlers.web_eval({ expression: "document.title" });
  await handlers.web_program({ action: "focus", page: "p1" });
  await handlers.os_act({ surface: "scripting", verb: "dictionary" });
  assert.equal(state.acted.size, 0);
  assert.equal(undelivered(state), false, "a run that only read has nothing to answer for");

  await handlers.ui_act({ kind: "press", path: [0, 2] });
  await handlers.web_eval({ expression: "document.querySelector('#theme-dark').click()" });
  await handlers.host_run({ command: "ls" });
  assert.deepEqual([...state.acted].sort(), ["host_run", "ui_act", "web_eval"]);
  assert.equal(undelivered(state), true);
  assert.equal(undelivered(state, true), false, "a preview on the app (the service says) is a delivery");

  await handlers.mod_preview({ parts: [{ kind: "web", css: "a{}" }] });
  assert.equal(undelivered(state), false);
  await handlers.mod_revert({ handle: "p1" });
  assert.equal(undelivered(state), true, "a preview taken back is no delivery");
  assert.equal(undelivered(state, false), true);

  // When the service can say nothing is showing in the app, a run that ends
  // that way is asked even if it touched nothing; unless it only took its own
  // preview back (asked to undo).
  const idle = watchDelivery({ mod_preview: ok, mod_revert: ok, web_inspect: ok });
  await idle.handlers.web_inspect({});
  assert.equal(undelivered(idle.state), false, "a bare loop can't tell: only a run that acted is asked");
  assert.equal(undelivered(idle.state, false), true, "nothing is showing and nothing was built");
  assert.equal(undelivered(idle.state, true), false);
  await idle.handlers.mod_preview({ parts: [{ kind: "web", css: "a{}" }] });
  await idle.handlers.mod_revert({ handle: "p1" });
  assert.equal(undelivered(idle.state, false), false, "it took its own change back, as asked");

  // A tool that failed did nothing.
  const failing = watchDelivery({ ui_act: async () => { throw new Error("no such control"); }, mod_preview: async () => { throw new Error("bad part"); } });
  await assert.rejects(failing.handlers.ui_act({ kind: "press", path: [0] }));
  await assert.rejects(failing.handlers.mod_preview({ parts: [] }));
  assert.equal(failing.state.acted.size, 0);
  assert.equal(failing.state.previewed, false);
});

// A scripted model stands in for Morse's (as in strands-runner.test.js).
let n = 0;
const call = (name, args = {}) => ({ type: "function_call", call_id: `c${++n}`, name, arguments: JSON.stringify(args) });
const answer = (...output) => ({ status: "completed", output, usage: { inputTokens: 10, outputTokens: 5 } });
const says = (text) => answer({ type: "message", role: "assistant", content: [{ type: "output_text", text }] });
const userTexts = (input) => input.filter((i) => i.role === "user").map((i) => i.content.filter((c) => c.type === "input_text").map((c) => c.text).join("\n")).filter(Boolean);
const base = (over = {}) => ({ workspace: tempDir("morse-delivery-"), model: "gpt-6-luna", emit: () => {}, ...over });

test("an agent that pressed the app's settings and finishes without a preview is told once to build it, and goes on", async () => {
  const done = [];
  const events = [];
  let steps = 0;
  const r = await runToolLoop(base({
    request: "Make Brave UI modern, glassmorphism with subtle animations",
    emit: (e) => events.push(e),
    handlers: {
      ui_act: async (a) => { done.push(["ui_act", a.kind]); return { ok: true }; },
      mod_preview: async (a) => { done.push(["mod_preview", a.parts.length]); return { handle: "p1", applied: true }; },
    },
    async step({ input }) {
      steps++;
      const said = userTexts(input);
      if (steps === 1) return answer(call("ui_act", { kind: "press", path: [0, 3] }));
      if (steps === 2) return says("Click Undo in Brave's theme confirmation banner to restore your previous theme.");
      // The third step sees Morse's note, as a turn of its own after the agent's last words.
      if (steps === 3) {
        assert.equal(said.length, 2);
        assert.equal(said[1], DELIVERY_NUDGE(["ui_act"]));
        return answer(call("mod_preview", { parts: [{ kind: "web", css: "body{backdrop-filter:blur(18px)}" }] }));
      }
      return says("Built the glass look as code in Brave's own pages, with a switch in its settings.");
    },
  }));
  assert.equal(steps, 4);
  assert.deepEqual(done, [["ui_act", "press"], ["mod_preview", 1]]);
  assert.match(r.summary, /Built the glass look as code/);
  assert.ok(events.some((e) => e.type === "progress" && e.line === "Checking how it was built"));
  const nudge = DELIVERY_NUDGE(["ui_act"]);
  assert.match(nudge, /^\(From Morse, not the person\.\)/);
  assert.match(nudge, /put that back exactly as it was, then build it/);
  assert.match(nudge, /you used `ui_act` and there is no `mod_preview`/);
});

// Seen for real: asked to "add the translation feature to texts" in Messages,
// an agent touched nothing and replied with where macOS's own Translate menu
// item is.
test("an agent that answers a request for a feature with how to use what the app already has is told once to build it", async () => {
  const built = [];
  const events = [];
  let steps = 0;
  const HOW_TO = "For a one-off translation, highlight the text inside the message bubble, then Control-click it and choose **Translate** if it's available.";
  const r = await runToolLoop(base({
    request: "Add a translation feature to texts", hasPreview: async () => built.length > 0,
    emit: (e) => events.push(e),
    handlers: {
      ui_tree: async () => ({ role: "window", name: "Messages" }),
      mod_preview: async (a) => { built.push(a.parts.map((p) => p.kind)); return { handle: "p1", applied: true }; },
    },
    async step({ input }) {
      steps++;
      const said = userTexts(input);
      if (steps === 1) return says(HOW_TO);                       // touched nothing
      if (steps === 2) {
        assert.equal(said.length, 2);
        assert.equal(said[1], DELIVERY_NUDGE([]));
        return answer(call("ui_tree", {}));
      }
      if (steps === 3) return answer(call("mod_preview", { parts: [{ kind: "backend", feature: "translate" }, { kind: "ui", overlay: { elements: [] } }] }));
      return says("Every message in another language now shows its translation under the bubble.");
    },
  }));
  assert.equal(steps, 4);
  assert.equal(built.length, 1);
  assert.match(r.summary, /shows its translation under the bubble/);
  assert.ok(events.some((e) => e.type === "progress" && e.line === "Checking how it was built"));
  const nudge = DELIVERY_NUDGE([]);
  assert.match(nudge, /^\(From Morse, not the person\.\) You are about to finish without building anything: there is no `mod_preview`/);
  assert.match(nudge, /telling them how to do it themselves, or where the app already has something like it \(a menu item, a shortcut, a setting\), is not an answer/);
  assert.match(nudge, /What the app already has is where you start/);
  // Seen for real: asked to add a feature to Morse that watches how the person uses
  // their apps and suggests features, an agent offered to watch one task if shown it.
  for (const text of [nudge, DELIVERY_NUDGE(["host_run"])]) {
    assert.match(text, /Neither is offering to do the feature's job once, by hand, in this chat, asking them to show or do something first, or describing what you could build: they asked for it to be built in, and to stay\./);
    assert.match(text, /telling them how to do it themselves, or where the app already has something like it/);
  }
  assert.match(nudge, /If the person only asked a question, and not for anything to be added or changed, give your answer again/);

  // A question is answered again, and the run ends: one note, never two.
  steps = 0;
  const q = await runToolLoop(base({
    request: "what is this app built with?", hasPreview: async () => false,
    handlers: {},
    async step() { steps++; return says("AppKit, with a web view for link previews."); },
  }));
  assert.equal(steps, 2);
  assert.match(q.summary, /AppKit/);

  // Asked to take its change back, it does, and that is the end of it.
  steps = 0;
  await runToolLoop(base({
    request: "undo that", hasPreview: async () => false,
    handlers: { mod_revert: async () => ({ reverted: true }) },
    async step() { steps++; return steps === 1 ? answer(call("mod_revert", { handle: "p1" })) : says("Taken back."); },
  }));
  assert.equal(steps, 2);
});

test("no note for a run that built it, one that only read, or one whose change is already on the app; and never twice", async () => {
  // Built it: acted (to trigger a code path), then previewed.
  let steps = 0;
  await runToolLoop(base({
    request: "add lyrics",
    handlers: { ui_act: async () => ({ ok: true }), mod_preview: async () => ({ handle: "p1" }) },
    async step() {
      steps++;
      if (steps === 1) return answer(call("ui_act", { kind: "press", path: [1] }), call("mod_preview", { parts: [{ kind: "web", css: "a{}" }] }));
      return says("Done.");
    },
  }));
  assert.equal(steps, 2);

  // Only read, then answered a question.
  steps = 0;
  await runToolLoop(base({
    request: "what is this app built with?",
    handlers: { web_inspect: async () => ({ ok: true }) },
    async step() { steps++; return steps === 1 ? answer(call("web_inspect", {})) : says("Electron."); },
  }));
  assert.equal(steps, 2);

  // A follow-up on a change that is already on the app (the service knows).
  steps = 0;
  await runToolLoop(base({
    request: "show me where it is", hasPreview: async () => true,
    handlers: { ui_act: async () => ({ ok: true }) },
    async step() { steps++; return steps === 1 ? answer(call("ui_act", { kind: "press", path: [1] })) : says("There."); },
  }));
  assert.equal(steps, 2);

  // The service says nothing is on the app, though this run previewed and the person undid it: told.
  // And an agent that still ends without a preview after the note is not told again.
  steps = 0;
  const seen = [];
  const r = await runToolLoop(base({
    request: "glass", hasPreview: async () => false,
    handlers: { host_run: async () => ({ exitCode: 0 }) },
    async step({ input }) {
      steps++;
      seen.push(userTexts(input).length);
      if (steps === 1) return answer(call("host_run", { command: "ls" }));
      return says(steps === 2 ? "Done." : "It can't be built here: I tried the page and the process, and both refused the attach.");
    },
  }));
  assert.equal(steps, 3, "one note, then the run ends");
  assert.deepEqual(seen, [1, 1, 2]);
  assert.match(r.summary, /can't be built here/);

  // Turned off (a host that checks delivery itself).
  steps = 0;
  await runToolLoop(base({
    request: "glass", deliveryCheck: false,
    handlers: { host_run: async () => ({ exitCode: 0 }) },
    async step() { steps++; return steps === 1 ? answer(call("host_run", { command: "ls" })) : says("Done."); },
  }));
  assert.equal(steps, 2);
});
