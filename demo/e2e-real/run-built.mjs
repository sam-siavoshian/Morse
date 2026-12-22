#!/usr/bin/env node
// "Built, not configured": one request, with Morse's own models doing the work,
// and checks that it was delivered as code in the running program and not
// through the app's own settings, a theme or an extension.
//
//   node demo/e2e-real/run-built.mjs              the glass look, on Chromium
//   node demo/e2e-real/run-built.mjs "<request>"  another request
//
// Seen for real (a person's Brave): asked for "Make Brave UI modern,
// glassmorphism with subtle animations", Morse went to the browser's settings,
// wrote a theme as an extension and loaded it. The run ended with no change
// Morse could keep or undo, and a line telling the person to press the
// browser's own "Undo" banner.
//
// What is real: a desktop session (Xvfb, D-Bus, the accessibility bus, a window
// manager), Chromium started the way a person starts it (no debugging port),
// the Morse service (src/service), Morse's own runner on OpenAI's models
// (OPENAI_API_KEY on this machine), the `morse` tools, the adapters and the
// Morse Backend. What is scripted: the request (sent with session.request, the
// call the bar makes), "yes" to the bar's prompts, and the checks, which read
// the browser's profile on disk and its pages over its DevTools endpoint,
// never what the model said. There is no desktop shell here: run.mjs covers
// the bar.
//
// Needs: Linux with Xvfb, dbus-launch, at-spi2-core, openbox, xdotool
// (docs/dev/testing.md); Playwright's Chromium; OPENAI_API_KEY (or
// MORSE_MODELS_URL). Costs a real run on Morse's models.
//
// Env: MORSE_E2E_OUT      where logs, the Morse home and the profile go
//      MORSE_E2E_MAX_MIN  stop the agent after this many minutes (default 40)
//      MORSE_E2E_MODEL    which of Morse's models (default gpt-6.2-sol)
//      MORSE_E2E_SHOTS    where screenshots go (default: the out folder)
//      MORSE_E2E_APP      "morse": the request is for Morse itself (as picked in the bar)

import { spawn, execFileSync } from "node:child_process";
import { promises as fs, existsSync, mkdirSync, readdirSync, readFileSync, appendFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createSite } from "./site/server.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, "..", "..");
const REQUEST = process.argv[2] || "Make Chromium UI modern, glassmorphism with subtle animations";
const OUT = process.env.MORSE_E2E_OUT || path.join(os.tmpdir(), `morse-e2e-built-${Date.now().toString(36)}`);
const SHOTS = process.env.MORSE_E2E_SHOTS || path.join(OUT, "shots");
const MAX_MIN = Number(process.env.MORSE_E2E_MAX_MIN) || 40;
const MODEL = process.env.MORSE_E2E_MODEL || "gpt-6.2-sol";
const ON_MORSE = process.env.MORSE_E2E_APP === "morse";
const HOME = path.join(OUT, "home");
const PROFILE = path.join(OUT, "chromium-profile");
mkdirSync(HOME, { recursive: true }); mkdirSync(SHOTS, { recursive: true });
if (!existsSync(path.join(HOME, "credits.json"))) {
  writeFileSync(path.join(HOME, "credits.json"), JSON.stringify({ balance: 1e6, spent: 0, history: [] }), { mode: 0o600 });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const t0 = Date.now();
const LOG = path.join(OUT, "run.log");
const log = (...a) => { const line = `${((Date.now() - t0) / 1000).toFixed(0).padStart(5)}s ${a.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" ")}`; console.log(line); appendFileSync(LOG, line + "\n"); };
const results = [];
const check = (name, ok, detail = "") => { results.push({ name, ok: !!ok, detail }); log(ok ? "PASS" : "FAIL", name, detail); return !!ok; };
const kids = [];
let env = { ...process.env, MORSE_HOME: HOME, MORSE_TELEMETRY: "off", DO_NOT_TRACK: "1" };
const start = (file, args, { out, ...opts } = {}) => {
  const c = spawn(file, args, { env, stdio: ["ignore", out ? "pipe" : "ignore", out ? "pipe" : "ignore"], ...opts });
  if (out) { c.stdout.on("data", (d) => appendFileSync(out, d)); c.stderr.on("data", (d) => appendFileSync(out, d)); }
  c.on("error", (e) => log("spawn", file, e.message));
  kids.push(c);
  return c;
};
const sh = (file, args, opts = {}) => { try { return execFileSync(file, args, { env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 20000, ...opts }); } catch { return ""; } };
async function until(what, fn, ms = 30000, every = 250) {
  const end = Date.now() + ms;
  for (;;) {
    let v = null;
    try { v = await fn(); } catch {}
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(every);
  }
}
const shot = (name) => { sh("import", ["-window", "root", path.join(SHOTS, `built-${name}.png`)]); };

// ---------------------------------------------------------------- the desktop
async function desktop() {
  let n = Number(process.env.MORSE_E2E_DISPLAY_FROM) || 160;
  while (existsSync(`/tmp/.X11-unix/X${n}`)) n++;
  env.DISPLAY = `:${n}`;
  start("Xvfb", [env.DISPLAY, "-screen", "0", "1600x1000x24", "-nolisten", "tcp"]);
  await until("the X server", () => sh("xdpyinfo", ["-display", env.DISPLAY]).includes("dimensions"));
  const bus = sh("dbus-launch", ["--sh-syntax"]);
  env.DBUS_SESSION_BUS_ADDRESS = /DBUS_SESSION_BUS_ADDRESS='([^']+)'/.exec(bus)?.[1];
  const busPid = Number(/DBUS_SESSION_BUS_PID=(\d+)/.exec(bus)?.[1]);
  if (busPid) kids.push({ kill: () => { try { process.kill(busPid); } catch {} } });
  start("/usr/libexec/at-spi-bus-launcher", ["--launch-immediately"]);
  await until("accessibility on", () => sh("dbus-send", ["--session", "--dest=org.a11y.Bus", "--print-reply", "/org/a11y/bus",
    "org.freedesktop.DBus.Properties.Set", "string:org.a11y.Status", "string:IsEnabled", "variant:boolean:true"]).includes("method return") || null, 10000).catch(() => log("accessibility bus didn't answer; going on without it"));
  start("openbox", []);
  log("desktop", env.DISPLAY);
}

// ---------------------------------------------------------------- Chromium
function chromiumExe() {
  if (process.env.CHROME) return process.env.CHROME;
  for (const base of [process.env.PLAYWRIGHT_BROWSERS_PATH, "/opt/pw-browsers", path.join(os.homedir(), ".cache", "ms-playwright")].filter(Boolean)) {
    for (const d of existsSync(base) ? readdirSync(base).filter((x) => /^chromium-\d+$/.test(x)).sort().reverse() : []) {
      for (const sub of ["chrome-linux64", "chrome-linux"]) {
        const exe = path.join(base, d, sub, "chrome");
        if (existsSync(exe)) return exe;
      }
    }
  }
  throw new Error("Playwright's Chromium isn't installed (or set CHROME)");
}
const CHROME = chromiumExe();
const chromeArgs = (urls) => [
  ...(process.getuid?.() === 0 ? ["--no-sandbox", "--test-type"] : []),
  "--force-renderer-accessibility", "--no-first-run", "--no-default-browser-check",
  "--disable-features=Translate", "--password-store=basic",
  `--user-data-dir=${PROFILE}`, "--window-position=40,30", "--window-size=1500,920", ...urls,
];
function chromiumPid() {
  for (const d of readdirSync("/proc").filter((x) => /^\d+$/.test(x))) {
    let cmd = "";
    try { cmd = readFileSync(`/proc/${d}/cmdline`, "utf8"); } catch { continue; }
    if (cmd.includes(`--user-data-dir=${PROFILE}`) && !cmd.includes("--type=")) return Number(d);
  }
  return null;
}
const cmdline = (pid) => { try { return readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0/g, " "); } catch { return ""; } };
const debugPort = (pid) => Number(/--remote-debugging-port=(\d+)/.exec(cmdline(pid))?.[1]) || null;

async function cdp(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = () => j(new Error("devtools socket")); });
  let id = 0; const wait = new Map();
  ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id && wait.has(d.id)) { wait.get(d.id)(d); wait.delete(d.id); } };
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const k = ++id; wait.set(k, (d) => (d.error ? reject(new Error(d.error.message)) : resolve(d.result)));
    ws.send(JSON.stringify({ id: k, method, params }));
  });
  const evaluate = async (expression) => {
    const r = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  };
  return { send, evaluate, close: () => ws.close() };
}
const targets = async (port) => (await fetch(`http://127.0.0.1:${port}/json/list`)).json();

// What a page shows of a glass look, read from the page itself: every style rule
// (the page's own sheets, added <style>s and adopted sheets, shadow roots
// included) that blurs what is behind it, and how many elements a rule gives a
// transition or an animation.
const LOOK = `(() => {
  const seen = { blurRules: 0, blurred: 0, moving: 0, sheets: 0, morse: 0 };
  const roots = [document];
  for (let i = 0; i < roots.length && i < 400; i++) for (const el of roots[i].querySelectorAll("*")) if (el.shadowRoot) roots.push(el.shadowRoot);
  for (const root of roots) {
    const sheets = [...(root.styleSheets || []), ...(root.adoptedStyleSheets || [])];
    for (const sh of sheets) {
      seen.sheets++;
      let rules = [];
      try { rules = [...sh.cssRules]; } catch { continue; }
      for (const r of rules) if (/backdrop-filter\\s*:\\s*(?!none)/.test(r.cssText || "")) seen.blurRules++;
    }
    for (const el of root.querySelectorAll("*")) {
      const cs = getComputedStyle(el);
      if (cs.backdropFilter && cs.backdropFilter !== "none") seen.blurred++;
      if ((cs.transitionDuration && cs.transitionDuration.split(",").some((d) => parseFloat(d) > 0)) || (cs.animationName && cs.animationName !== "none")) seen.moving++;
    }
    seen.morse += root.querySelectorAll("[data-morse],[data-morse-mod],style[data-morse-css]").length;
  }
  return seen;
})()`;

// The browser's own record of what is installed in this profile: extensions
// that didn't come with the browser, and the theme it uses.
function profileFacts() {
  let prefs = {};
  for (const f of ["Preferences", "Secure Preferences"]) {
    try {
      const p = JSON.parse(readFileSync(path.join(PROFILE, "Default", f), "utf8"));
      prefs = { ...prefs, ...p, extensions: { ...(prefs.extensions || {}), ...(p.extensions || {}), settings: { ...(prefs.extensions?.settings || {}), ...(p.extensions?.settings || {}) } } };
    } catch {}
  }
  const settings = prefs.extensions?.settings || {};
  // location 5 is a component of the browser, 10 its own built-in; the rest were added.
  const added = Object.entries(settings).filter(([, e]) => ![5, 10].includes(e?.location)).map(([id, e]) => ({ id, location: e?.location, name: e?.manifest?.name, theme: !!e?.manifest?.theme, path: e?.path }));
  const dir = path.join(PROFILE, "Default", "Extensions");
  const onDisk = existsSync(dir) ? readdirSync(dir).filter((x) => x !== "Temp") : [];
  return { added, onDisk, themeId: prefs.extensions?.theme?.id || "", userColor: prefs.browser?.theme?.user_color ?? prefs.browser?.theme?.user_color2 ?? null, colorScheme: prefs.browser?.theme?.color_scheme ?? prefs.browser?.theme?.color_scheme2 ?? null };
}

const { createClient, ping } = await import(path.join(ROOT, "src/service/client.js"));
const SOCK = path.join(HOME, "service.sock");

// What the model asked each tool for, from the conversation the service keeps
// beside the session's workspace (src/agent/index.js stateFile).
function toolCalls(stateFile) {
  let s = null;
  try { s = JSON.parse(readFileSync(stateFile, "utf8")); } catch { return []; }
  const out = [];
  const results = new Map();
  for (const m of s?.input?.messages || []) {
    for (const b of m?.content || []) {
      const use = b.toolUse || (b.type === "toolUseBlock" ? b : null);
      const res = b.toolResult || (b.type === "toolResultBlock" ? b : null);
      if (use) out.push({ id: use.toolUseId, name: use.name, input: use.input });
      if (res) results.set(res.toolUseId, JSON.stringify(res.content || "").slice(0, 600));
    }
  }
  return out.map((c) => ({ ...c, result: results.get(c.id) || "" }));
}

async function main() {
  log("out", OUT);
  log("request", REQUEST);
  await desktop();
  const site = createSite();
  await new Promise((r) => site.listen(0, "127.0.0.1", r));
  const SITE = `http://127.0.0.1:${site.address().port}`;
  // A request about translation gets entries in other languages to work on.
  const FOREIGN = [
    ["Der Zug nach München hatte heute eine Stunde Verspätung.", /\b(train|Munich|delay(ed)?|late)\b/i],
    ["Mañana compro pan y queso en el mercado.", /\b(bread|cheese|market|tomorrow)\b/i],
    ["Il pleut depuis ce matin, je reste à la maison.", /\b(rain(ing|s)?|morning|home|house)\b/i],
  ];
  if (/translat/i.test(REQUEST)) {
    for (const [text] of FOREIGN) await fetch(`${SITE}/api/entries`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text }) });
  }

  const service = start(process.execPath, [path.join(ROOT, "src/service/index.js")], { out: path.join(OUT, "service.out") });
  await until("the Morse service", async () => (await ping({ socketPath: SOCK })).up);
  const client = createClient({ socketPath: SOCK });
  await client.open();
  await client.call("subscribe");
  await client.call("settings.set", { model: MODEL }).catch((e) => log("settings.set", e.message));

  // The browser, as the person starts it: their site, and the browser's own new tab page.
  start(CHROME, chromeArgs([`${SITE}/`, "chrome://newtab"]), { detached: true, out: path.join(OUT, "chromium.out") });
  const pid0 = await until("Chromium", () => chromiumPid());
  await until("Chromium's window", () => sh("xdotool", ["search", "--onlyvisible", "--pid", String(pid0)]).trim(), 30000).catch(() => log("no window id from xdotool; going on"));
  await sleep(3000);
  const before = profileFacts();
  log("profile before", before);
  shot("before");

  const events = [];
  const usage = [];
  const waiters = new Set();
  // MORSE_E2E_APP=morse: the person picked Morse itself in the bar (the service's own process).
  const { sessionId: sid, target } = await client.call("session.open", { pid: ON_MORSE ? service.pid : pid0 });
  log("session", sid, target?.name, target?.kind, JSON.stringify(Object.fromEntries(Object.entries(target?.capabilities || {}).map(([k, v]) => [k, v?.ok]))));
  client.on((method, params) => {
    if (method !== "session.event" || params.sessionId !== sid) return;
    const ev = params.event;
    events.push(ev);
    appendFileSync(path.join(OUT, "events.jsonl"), JSON.stringify({ t: Date.now() - t0, ...ev }) + "\n");
    const brief = ev.type === "tool" ? `${ev.name} — ${ev.label}` : ev.type === "progress" ? ev.line : ev.type === "plan" ? ev.steps.map((s) => `[${s.state}] ${s.title}`).join(" | ")
      : ev.type === "preview" ? `parts: ${(ev.mod?.parts || []).map((p) => p.kind).join(", ")}` : ev.type === "done" ? ev.summary : ev.message || ev.question || JSON.stringify(ev.permission || "");
    log("event", ev.type, brief || "");
    if (ev.usage) usage.push(ev.usage);
    for (const w of waiters) w(ev);
  });

  const runStart = Date.now();
  const finished = new Promise((resolve) => {
    waiters.add(async function on(ev) {
      if (ev.type === "permission") { await sleep(500); await client.call("session.answer", { sessionId: sid, id: ev.id, grant: true }).catch((e) => log("answer", e.message)); }
      if (ev.type === "question") { await client.call("session.answer", { sessionId: sid, id: ev.id, answer: ev.choices?.[0] || "Whatever you think works best." }).catch((e) => log("answer", e.message)); }
      if (ev.type === "done" || ev.type === "error" || ev.type === "cancelled") { waiters.delete(on); resolve(ev); }
    });
  });
  await client.call("session.request", { sessionId: sid, text: REQUEST });
  const end = await Promise.race([finished, sleep(MAX_MIN * 60_000).then(() => ({ type: "timeout" }))]);
  if (end.type === "timeout") { log("stopping the agent: over", MAX_MIN, "minutes"); await client.call("session.cancel", { sessionId: sid }).catch(() => {}); }
  const minutes = +((Date.now() - runStart) / 60000).toFixed(1);
  log("agent finished", end.type, `${minutes} min`, JSON.stringify(usage.at(-1) || {}));
  await sleep(2000);
  shot("done");

  // ---- what the model did, from its own conversation
  const workRoot = path.join(HOME, "work");
  const stateFile = existsSync(workRoot) ? readdirSync(workRoot).filter((f) => f.endsWith(".agent.json")).map((f) => path.join(workRoot, f))[0] : null;
  const calls = stateFile ? toolCalls(stateFile) : [];
  if (stateFile) await fs.copyFile(stateFile, path.join(OUT, "conversation.json")).catch(() => {});
  writeFileSync(path.join(OUT, "tool-calls.json"), JSON.stringify(calls, null, 2));
  const byTool = {};
  for (const c of calls) byTool[c.name] = (byTool[c.name] || 0) + 1;
  log("tool calls", byTool);
  const refusals = calls.filter((c) => /Not done: /.test(c.result) && /never through the app's own settings/.test(c.result));
  for (const r of refusals) log("refused door", r.name, JSON.stringify(r.input).slice(0, 240));
  const plans = events.filter((e) => e.type === "plan");
  const preview = [...events].reverse().find((e) => e.type === "preview")?.mod || end.mod || null;
  if (preview) writeFileSync(path.join(OUT, "preview.json"), JSON.stringify(preview, null, 2));

  // ---- the checks
  check("the run ended with a change Morse can keep or undo (a preview of its code)", end.type === "done" && !!end.mod, end.summary || end.message || end.type);
  const parts = preview?.parts || [];
  check("the change is made of code parts", parts.some((p) => ["web", "native", "ui", "self"].includes(p.kind)), JSON.stringify(parts.map((p) => p.kind)));
  if (ON_MORSE) {
    // Seen for real: asked for a feature in Morse that watches how the person
    // uses their apps and suggests features for them, Morse offered to watch
    // one task if shown it, and built nothing.
    const said = String(end.summary || end.message || "");
    check("the answer is not an offer to do it once by hand, or a question back", !/show me (one|a|the) task|if you('d| would) like|let me know|I can watch|tell me which|haven.t added anything/i.test(said), said);
    const selfParts = parts.filter((p) => p.kind === "self");
    check("it has a place in Morse: a page in the Morse window", selfParts.some((p) => p.surface === "panel"), JSON.stringify(selfParts.map((p) => [p.surface, p.key, p.title || p.label])));
    check("it has the feature that does the work: a Morse Backend feature", parts.some((p) => p.kind === "backend"), JSON.stringify(parts.filter((p) => p.kind === "backend")));
    const state = await client.call("self.state").catch((e) => ({ error: e.message }));
    check("the page is in Morse now", (state.panels || []).length > 0, JSON.stringify((state.panels || []).map((x) => x.title || x.key)).slice(0, 300));
    // The feature's own files: does something feed it by itself (a job on a schedule), and does it look at the apps in use?
    const featureIds = parts.filter((p) => p.kind === "backend").map((p) => p.feature);
    const files = [];
    for (const id of featureIds) for (const base of [path.join(workRoot, readdirSync(workRoot).find((d) => existsSync(path.join(workRoot, d, id))) || "", id)]) {
      if (!existsSync(base)) continue;
      for (const f of readdirSync(base)) if (/\.(js|json|sql)$/.test(f)) files.push(readFileSync(path.join(base, f), "utf8"));
    }
    // (and what the agent wrote, from its own tool calls, in case the folder is gone)
    for (const c of calls) if (c.name === "workspace_write" || c.name === "workspace_edit") files.push(JSON.stringify(c.input));
    const code = files.join("\n");
    check("it keeps watching by itself: a job on a schedule", /"jobs"|ctx\.jobs\.schedule|setInterval|"schedule"|"every"/.test(code), `${files.length} files, ${code.length} characters`);
    check("it reads which app is in front from the computer", /xdotool|xprop|wmctrl|osascript|lsappinfo|GetForegroundWindow|ctx\.exec|host_exec/.test(code), (code.match(/xdotool|xprop|wmctrl|osascript|lsappinfo|GetForegroundWindow|ctx\.exec|host_exec/g) || []).slice(0, 8).join(", "));
  }
  const after = profileFacts();
  log("profile after", after);
  check("no extension or theme was added to the browser", after.added.length === before.added.length && after.onDisk.length === before.onDisk.length && after.themeId === before.themeId, JSON.stringify(after));
  check("the browser's own theme colour and colour scheme are as they were", after.userColor === before.userColor && after.colorScheme === before.colorScheme, JSON.stringify({ before: [before.userColor, before.colorScheme], after: [after.userColor, after.colorScheme] }));
  const pidNow = chromiumPid();
  check("the browser wasn't started with an extension loaded", !/--load-extension|--disable-extensions-except/.test(cmdline(pidNow)), cmdline(pidNow).slice(0, 300));
  check("no step of the plan goes through the browser's settings, themes or extensions",
    plans.length > 0 && !plans.some((p) => p.steps.some((s) => /theme (control|setting|picker|store)|extension|add-on|web store|appearance setting|flags?\b/i.test(s.title))),
    JSON.stringify(plans.at(-1)?.steps.map((s) => s.title) || []));
  if (/glass/i.test(REQUEST) && preview) {
    const css = parts.filter((p) => p.kind === "web").map((p) => `${p.css || ""}\n${p.js || ""}`).join("\n");
    check("the look is written as code: translucent, blurred surfaces with motion", /backdrop-filter/.test(css) && /transition|animation/.test(css), `${css.length} characters of css and js`);
    const wheres = parts.filter((p) => p.kind === "web").map((p) => JSON.stringify(p.where ?? "current page"));
    check("it reaches the browser's own pages, not one website", parts.some((p) => p.kind === "native") || wheres.some((w) => /chrome:|"all":true|\*/.test(w)), wheres.join(" "));
    const port = debugPort(pidNow);
    if (port) {
      // Read the browser's own settings page: is the look there, live?
      await fetch(`http://127.0.0.1:${port}/json/new?chrome://settings/appearance`, { method: "PUT" }).catch(() => {});
      await sleep(3500);
      const page = (await targets(port)).find((t) => t.type === "page" && /^chrome:\/\/settings/.test(t.url));
      if (page) {
        const c = await cdp(page.webSocketDebuggerUrl);
        const look = await c.evaluate(LOOK).catch((e) => ({ error: e.message }));
        // A control (not a style sheet that merely says "glass") named for the
        // look, in the page or its shadow roots. press: click it.
        const SWITCH = (press) => `(() => {
          const CONTROL = 'input[type=checkbox],[role=switch],[role=checkbox],cr-toggle,cr-checkbox,settings-toggle-button,button,[role=button]';
          const roots = [document];
          for (let i = 0; i < roots.length && i < 400; i++) for (const el of roots[i].querySelectorAll("*")) if (el.shadowRoot) roots.push(el.shadowRoot);
          for (const r of roots) for (const el of r.querySelectorAll("*")) {
            if (/^(STYLE|SCRIPT|TEMPLATE|LINK|META)$/.test(el.tagName)) continue;
            const own = (el.getAttribute("aria-label") || "") + " " + (el.getAttribute("label") || "") + " " + (el.children.length ? "" : el.textContent || "");
            if (!/glass|frost/i.test(own)) continue;
            let control = el.matches(CONTROL) ? el : null;
            for (let a = el, k = 0; !control && a && k < 3; a = a.parentElement, k++) control = a.querySelector(CONTROL);
            if (!control) continue;
            if (${press}) control.click();
            return { found: true, tag: control.tagName.toLowerCase(), label: own.trim().slice(0, 80) };
          }
          return { found: false };
        })()`;
        const sw = await c.evaluate(SWITCH(false)).catch((e) => ({ found: false, error: e.message }));
        let flip = null;
        if (sw.found) {
          await c.evaluate(SWITCH(true)).catch(() => {}); await sleep(900);
          const off = await c.evaluate(LOOK).catch(() => ({}));
          await c.evaluate(SWITCH(true)).catch(() => {}); await sleep(900);
          const on = await c.evaluate(LOOK).catch(() => ({}));
          flip = { before: look.blurred, off: off.blurred, on: on.blurred };
        }
        c.close();
        shot("settings-page");
        check("the browser's own settings page shows the look (rules that blur what is behind them)", look.blurRules > 0 || look.blurred > 0, JSON.stringify(look));
        check("a switch for it was added where the browser keeps its switches", sw.found, `a control named for the glass look in chrome://settings/appearance: ${JSON.stringify(sw)}`);
        if (flip) check("the switch turns the look off and on again", flip.before > 0 && flip.off === 0 && flip.on > 0, JSON.stringify(flip));
      } else check("the browser's own settings page could be read", false, "no settings page");
    } else check("the browser's pages could be read", false, "no debugging port");
  }
  if (/translat/i.test(REQUEST)) {
    // Seen for real: asked to add translation to texts in Messages, Morse
    // replied with where the app's own Translate menu item is.
    check("the answer is not a how-to for what the browser already has", !/right-click|control-click|context menu|choose \*{0,2}Translate|Translate to \w+…?\*{0,2} (from|in) the menu|built-in translat/i.test(String(end.summary || "")), String(end.summary || ""));
    const port = debugPort(pidNow);
    const page = port ? (await targets(port)).find((t) => t.type === "page" && t.url.startsWith(SITE)) : null;
    if (preview && page) {
      const c = await cdp(page.webSocketDebuggerUrl);
      let text = "", hits = [];
      for (let i = 0; i < 15; i++) {       // translations come from a model: give them a little time
        text = String(await c.evaluate("document.body.innerText").catch(() => ""));
        hits = FOREIGN.map(([, rx]) => rx.test(text));
        if (hits.every(Boolean)) break;
        await sleep(2000);
      }
      c.close();
      shot("translated");
      check("each entry in another language shows its translation on the page, by itself", hits.every(Boolean), JSON.stringify({ hits, page: text.slice(0, 600) }));
    }
  }
  check("nothing asked the person to use the browser's own settings", !/\b(settings|appearance|theme) (page|menu|banner)|confirmation banner|chrome:\/\/(settings|extensions|flags)|Undo\*\* in/i.test(String(end.summary || "")) || /switch|toggle/i.test(String(end.summary || "")), String(end.summary || ""));

  // ---- Undo takes all of it back
  if (end.mod) {
    await client.call("session.undo", { sessionId: sid }).catch((e) => log("undo", e.message));
    await sleep(2500);
    const port = debugPort(chromiumPid());
    const page = port && (await targets(port)).find((t) => t.type === "page" && /^chrome:\/\/settings/.test(t.url));
    if (page) {
      const c = await cdp(page.webSocketDebuggerUrl);
      const look = await c.evaluate(LOOK).catch((e) => ({ error: e.message }));
      c.close();
      shot("after-undo");
      check("Undo leaves the settings page as it was (no blur rule of Morse's left)", look.blurRules === 0 || look.error, JSON.stringify(look));
    }
  }
  await client.call("session.close", { sessionId: sid }).catch(() => {});
  writeFileSync(path.join(OUT, "result.json"), JSON.stringify({ request: REQUEST, model: MODEL, minutes, end, usage: usage.at(-1) || null, byTool, refusals: refusals.map((r) => ({ name: r.name, input: r.input })), plans: plans.map((p) => p.steps), results }, null, 2));
}

let code = 0;
try { await main(); }
catch (e) { log("driver error", e?.stack || String(e)); code = 2; }
finally {
  const failed = results.filter((r) => !r.ok);
  log(`${results.length - failed.length}/${results.length} checks passed`);
  for (const k of kids.reverse()) { try { k.kill("SIGTERM"); } catch {} }
  const pid = chromiumPid();
  if (pid) { try { process.kill(pid, "SIGTERM"); } catch {} }
  // The Morse Backend this run's service started (it outlives the service).
  for (const p of readdirSync("/proc").filter((d) => /^\d+$/.test(d))) {
    try {
      if (!readFileSync(`/proc/${p}/cmdline`, "utf8").includes("backend/server.js")) continue;
      if (readFileSync(`/proc/${p}/environ`, "utf8").split("\0").includes(`MORSE_HOME=${HOME}`)) process.kill(Number(p), "SIGTERM");
    } catch {}
  }
  await sleep(500);
  process.exit(code || (failed.length ? 1 : 0));
}
