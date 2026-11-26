// The closed set of tools the `morse` MCP server offers the agent, as listed in
// ARCHITECTURE.md. Pure data plus two helpers. Imported by the MCP server (to
// answer tools/list), by the API runner (as API tool definitions) and by the
// tests. It imports nothing from other areas.
//
// The input schemas mirror what the service and the adapters actually accept
// (src/service/sessions.js agentSessions/agentMods/agentBackend, the adapters'
// inspect queries, src/adapters/native/schema.js, src/adapters/ui/overlay.js).
// When one of those changes, change the schema here too, or the agent is told
// to send fields nobody reads.

const str = (description, extra = {}) => ({ type: "string", description, ...extra });
const int = (description) => ({ type: "integer", description });
const PAGE = str("Which page: an id from web_pages, or a URL pattern such as 'chrome://settings*' (the first page that matches). Default: the page the person is looking at.");
const obj = (properties, required = [], description) => ({
  type: "object", ...(description && { description }), properties, ...(required.length && { required }), additionalProperties: false,
});

// A mod part, as src/mods/schema.js validates it. Kept loose on the nested
// native/ui objects (their validators give precise errors); strict on kind.
const PART = {
  type: "object",
  description:
    "One part of a mod. web: { kind:'web', css?, js?, deep?, where? }. native: { kind:'native', target:{kind:'export',symbol,module?} | " +
    "{kind:'signature',module,pattern} | {kind:'offset',module,offset}, action:{kind:'observe',onEnter?,onLeave?} | " +
    "{kind:'replace',retType,argTypes,body} }. ui: { kind:'ui', overlay:{ anchor?, elements:[{type:'button'|'panel'|'text'|'label'|'toggle'|'group',…}] } }. " +
    "backend: { kind:'backend', feature:'<id>', dir?:'<folder in your workspace>' }.",
  properties: {
    kind: { type: "string", enum: ["web", "native", "ui", "backend"] },
    css: str("web: CSS added to the page."),
    deep: { type: "boolean", description: "web: also apply the CSS inside every shadow root (web components, e.g. a browser's own settings and new-tab pages)." },
    where: {
      type: "object",
      description: "web: which pages get the part. Omit for the page the person is looking at. page: one page id from web_pages. " +
        "url: a URL pattern or list of them, * matching anything (e.g. 'chrome://settings*', 'https://mail.example.com/*'); every matching page gets it, " +
        "including pages opened or navigated to later. window: every page in that window id, now and later. all: every page of the program.",
      properties: {
        page: str("A page id from web_pages."),
        url: { anyOf: [{ type: "string" }, { type: "array", items: { type: "string" }, minItems: 1 }], description: "URL pattern(s); * matches anything." },
        window: int("A window id from web_pages."),
        all: { type: "boolean", description: "Every page of the program." },
      },
      additionalProperties: false,
    },
    js: str("web: the body of a function that receives the tracked kit as its parameter `morse` (there is no global); everything made through it is undone on revert. Call your backend with morse.backend('<id>').get(path) / .post(path, json) / .call(path, init), each resolving { ok, status, contentType, body } (binary bodies as Uint8Array); receive pushes by long-polling get('/_morse/events?since=<next>&wait=25000')."),
    target: { type: "object", description: "native: the function to hook.", additionalProperties: true },
    action: { type: "object", description: "native: observe or replace.", additionalProperties: true },
    overlay: { type: "object", description: "ui: an overlay Morse draws over the app window.", additionalProperties: true },
    feature: str("backend: the id of a feature in your workspace."),
    dir: str("backend: the feature folder, relative to your workspace (defaults to the feature id)."),
  },
  required: ["kind"],
  additionalProperties: true,
};

export const TOOL_DEFS = [
  {
    name: "target_info",
    label: "Reading what this app is",
    description:
      "Facts about the app you are changing: name, kind (electron, native, browser…), version, process ids, " +
      "platform and arch, and which adapters (web, native, ui) can operate on it, with the reason when one cannot.",
    inputSchema: obj({}),
  },
  {
    name: "dossier",
    label: "Reading what REA learned",
    description:
      "What REA already learned about this app version. Sections: summary, components, js (modules, IPC, bridges, " +
      "routes, commands), native (exports, imports, classes, hookable candidates), evidence, limits, or all. " +
      "For anything deeper, call the `rea` tools directly.",
    inputSchema: obj({ section: str("Which section (default summary).", { enum: ["summary", "components", "js", "native", "evidence", "limits", "all"] }) }),
  },
  {
    name: "web_inspect",
    label: "Looking at the app's page",
    description:
      "Read a live page of the app's Chromium renderer: by default the one the person is looking at, or any page from " +
      "web_pages with `page` (a browser's own settings or new-tab page, an Electron app's other window). what=outline " +
      "(default): a DOM outline with a selector per node, from `root`, `depth` levels deep (max 6). what=element: the " +
      "elements matching `selector` with their text, box, attributes and main styles; `deep` looks inside shadow roots. " +
      "what=computed: computed styles of `selector` (`props` to choose). what=listeners: event listeners on `selector`. " +
      "what=globals: the page's own global names. Read-only.",
    inputSchema: obj({
      page: PAGE,
      what: str("Which view.", { enum: ["outline", "element", "computed", "listeners", "globals"] }),
      deep: { type: "boolean", description: "element: also search inside shadow roots." },
      selector: str("CSS selector (computed, listeners)."),
      root: str("CSS selector to start the outline from (default body)."),
      depth: int("Outline depth, 1-6 (default 3)."),
      props: { type: "array", items: { type: "string" }, description: "CSS properties to read (computed)." },
    }),
  },
  {
    name: "web_eval",
    label: "Trying code in the app's page",
    description:
      "Evaluate a JavaScript expression in the app's renderer and return its JSON value (promises are awaited). " +
      "Use it to read state and try ideas. Nothing done here is tracked or saved: a change you want to keep goes " +
      "in a web part through mod_preview.",
    inputSchema: obj({ expression: str("The JS expression."), page: PAGE }, ["expression"]),
  },
  {
    name: "web_pages",
    label: "Listing the app's pages and windows",
    description:
      "Every page the program shows and the windows they are in: tabs, other windows, <webview>s and the program's own " +
      "pages (for a browser: settings, new tab, history, downloads…). Each page has an id, url, title, window, kind " +
      "(page, internal, extension, webview, devtools) and access: write (can be read and changed), read (look only: the " +
      "program's security settings) or none (passwords, payment details, other sites' data: never touched). Read-only.",
    inputSchema: obj({}),
  },
  {
    name: "web_open",
    label: "Opening a page in the app",
    description:
      "Open a tab or window at `url` (a website or one of the program's own pages, e.g. chrome://settings). Parts whose " +
      "`where` matches it are already in it when it loads. Returns { page, window, handle }; web_program with " +
      "action='undo' and the handle closes it, and it is closed when the session ends unless the person keeps it. " +
      "Some apps (most Electron apps) don't let anyone open windows this way; then it fails with the app's reason.",
    inputSchema: obj({
      url: str("The full address, with its scheme."),
      window: { anyOf: [{ type: "integer" }, { type: "string", enum: ["new"] }], description: "A window id from web_pages to open the tab in, or 'new' for a new window. Default: the program's current window." },
      background: { type: "boolean", description: "Open without bringing it to the front." },
    }, ["url"]),
  },
  {
    name: "web_close",
    label: "Closing a page in the app",
    description:
      "Close one page (tab or window). Undo with web_program action='undo' reopens the same address, without its history " +
      "or anything typed into it, so close the person's own pages only when they asked.",
    inputSchema: obj({ page: str("The page id from web_pages.") }, ["page"]),
  },
  {
    name: "web_program",
    label: "Changing the app's windows",
    description:
      "One action on the program as a whole. focus: bring `page` to the front. navigate: send `page` to `url`. reload: " +
      "reload `page`. move: put `page` in `window` (an id or 'new'; the tab reloads there). window: set a window's `bounds` " +
      "and/or `state` (by `window` id or by `page`). downloads: `behavior` allow (into the absolute folder `path`), deny or " +
      "default, while Morse is connected. permission: set one site permission (`name`, `setting`) for `origin`, only for " +
      "a site the person says is theirs, while Morse is connected. badge: the dock badge `text` (macOS). undo: take back an " +
      "earlier action by its `handle`. Every action but focus and reload returns a handle and is undone when the session ends.",
    inputSchema: obj({
      action: str("The action.", { enum: ["focus", "navigate", "reload", "move", "window", "downloads", "permission", "badge", "undo"] }),
      page: PAGE,
      url: str("navigate: the full address."),
      window: { anyOf: [{ type: "integer" }, { type: "string", enum: ["new"] }], description: "move: the destination window id or 'new'. window: which window." },
      bounds: obj({ left: int("Pixels from the screen's left."), top: int("Pixels from the screen's top."), width: int("Width in pixels."), height: int("Height in pixels.") }, [], "window: the new position and size (any of them)."),
      state: str("window: the window state.", { enum: ["normal", "minimized", "maximized", "fullscreen"] }),
      behavior: str("downloads: what the program does with downloads.", { enum: ["allow", "deny", "default"] }),
      path: str("downloads: the absolute folder downloads go to (with behavior allow)."),
      origin: str("permission: the site, like https://example.com."),
      name: str("permission: which permission.", { enum: ["notifications", "geolocation", "clipboard-read", "clipboard-write", "window-management", "local-fonts", "idle-detection", "screen-wake-lock", "background-sync", "persistent-storage", "midi"] }),
      setting: str("permission: the setting (default granted).", { enum: ["granted", "denied", "prompt"] }),
      text: str("badge: up to 8 characters; empty clears it."),
      handle: str("undo: the handle an earlier action returned."),
    }, ["action"]),
  },
  {
    name: "native_inspect",
    label: "Looking inside the app's process",
    description:
      "Read the running native process through Frida. what=modules (default) | exports (module, filter?) | " +
      "imports (module) | ranges (protection?) | read (address, length ≤ 4096) | scan (module, pattern: byte " +
      "signature like '48 8b ?? e8') | objc-classes (filter?) | objc-methods (class). `limit` caps list sizes. Read-only.",
    inputSchema: obj({
      what: str("Which query.", { enum: ["modules", "exports", "imports", "ranges", "read", "scan", "objc-classes", "objc-methods"] }),
      module: str("Module name."),
      filter: str("Case-insensitive regex on names."),
      address: str("Address, 0x-hex (read)."),
      length: int("Bytes to read (read)."),
      pattern: str("Byte signature (scan)."),
      protection: str("Range protection, e.g. r-x (ranges)."),
      class: str("ObjC class name (objc-methods)."),
      limit: int("Maximum entries."),
    }),
  },
  {
    name: "native_hook",
    label: "Watching a function in the app",
    description:
      "Install a live, read-only observe hook to confirm a function is the one you want (when it runs, with what " +
      "arguments). Only action kind 'observe' is accepted here; to change behaviour put a native part with a " +
      "'replace' action in mod_preview, so it is tracked and revertible.",
    inputSchema: obj({
      target: {
        type: "object",
        description: "{kind:'export', symbol, module?} | {kind:'signature', module, pattern} | {kind:'offset', module, offset}.",
        properties: {
          kind: { type: "string", enum: ["export", "signature", "offset"] },
          module: { type: "string" }, symbol: { type: "string" }, pattern: { type: "string" },
          offset: { type: "string", description: "0x-hex offset from the module base." },
        },
        required: ["kind"],
        additionalProperties: false,
      },
      action: {
        type: "object",
        description: "{kind:'observe', onEnter?, onLeave?}: Frida JS bodies run inside the target.",
        properties: { kind: { type: "string", enum: ["observe"] }, onEnter: { type: "string" }, onLeave: { type: "string" } },
        required: ["kind"],
        additionalProperties: false,
      },
    }, ["target", "action"]),
  },
  {
    name: "ui_tree",
    label: "Reading the app's controls",
    description:
      "Read the OS accessibility tree of the app's window (roles, names, values, bounds, paths), on any kind of app. " +
      "what=tree (default) | find (controls whose name or role matches `text`) | bounds (the window's rectangle).",
    inputSchema: obj({
      what: str("Which view.", { enum: ["tree", "find", "bounds"] }),
      text: str("Regex to match (find)."),
      limit: int("Maximum matches (find)."),
    }),
  },
  {
    name: "ui_act",
    label: "Using the app's controls",
    description:
      "Act on one control through the accessibility layer: press it, set its value, or focus it. Identify it by the " +
      "node's `id` (or `path`) from ui_tree. A one-off action, not part of a mod.",
    inputSchema: obj({
      kind: str("The action.", { enum: ["press", "setValue", "focus"] }),
      path: { anyOf: [{ type: "string" }, { type: "array", items: { type: "integer" } }], description: "The control's `id` from ui_tree (a JSON path such as \"[0,2]\"), or its `path` array." },
      value: str("Value for setValue."),
    }, ["kind", "path"]),
  },
  {
    name: "screenshot",
    label: "Looking at the app",
    description: "An image of the app's window as it looks now. Use it before and after a change.",
    inputSchema: obj({}),
  },
  {
    name: "backend_deploy_feature",
    label: "Deploying a backend feature",
    description:
      "Deploy (or redeploy) a feature folder from your workspace to the local Morse Backend. The folder holds " +
      "feature.json ({ id (= folder name), title, handler:'handler.js', routes:[{method,path,handler}], jobs?:[export names], " +
      "schedules?:[{job, every:'5m'}], database?: true | {migrations:'migrations'}, permissions:{hosts:[], secrets:[], " +
      "capabilities:[]}, limits? }), handler.js (route exports (req, res, ctx), job exports (job, ctx)) and, for a " +
      "database, migrations/NNN_name.sql. The full contract is .reference/backend-README.md in your workspace. " +
      "Returns { ok, id, permissions }; a failed deploy is an error listing every problem.",
    inputSchema: obj({ dir: str("The feature folder, relative to your workspace.") }, ["dir"]),
  },
  {
    name: "backend_call",
    label: "Testing a backend feature",
    description:
      "Call one route of a deployed feature, as the client part would, and get { ok, status, contentType, body }. " +
      "Use it to test every route, to read back what the feature stored, and to read its push feed " +
      "(GET /_morse/events?since=0).",
    inputSchema: obj({
      feature: str("Feature id."),
      path: str("Route path under the feature, with any query, e.g. /notes?track=42."),
      method: str("HTTP method (default GET)."),
      body: { description: "Request body: a JSON value (sent as application/json) or a string." },
      headers: { type: "object", additionalProperties: { type: "string" }, description: "Extra request headers." },
    }, ["feature", "path"]),
  },
  {
    name: "backend_logs",
    label: "Reading backend logs",
    description: "Recent log and error lines of a deployed feature: ctx.log and console output, thrown errors, crashes, timeouts, failed jobs.",
    inputSchema: obj({ feature: str("Feature id."), limit: int("How many recent lines (default 50).") }, ["feature"]),
  },
  {
    name: "mod_preview",
    label: "Previewing the change",
    description:
      "Apply a change to the running app live, unsaved: all parts together (client parts plus the backend part they " +
      "call), all or nothing. A new preview replaces the previous one. Returns a handle for mod_revert. This is the " +
      "only way to make a change the person can keep.",
    inputSchema: obj({ parts: { type: "array", minItems: 1, items: PART, description: "The mod's parts." } }, ["parts"]),
  },
  {
    name: "mod_revert",
    label: "Undoing the preview",
    description: "Undo the live preview, leaving the app exactly as it was.",
    inputSchema: obj({ handle: str("The handle mod_preview returned.") }, ["handle"]),
  },
  {
    name: "mod_save",
    label: "Saving the mod",
    description:
      "Save the live preview as a mod that comes back whenever this app runs. Call it only when the person asked " +
      "you to save; otherwise they keep the preview from the overlay.",
    inputSchema: obj({ title: str("A short plain title.") }, ["title"]),
  },
  {
    name: "report",
    label: null,
    description: "Show the person one short progress line in the overlay, e.g. 'Found where the playlist is drawn'.",
    inputSchema: obj({ message: str("One plain sentence.") }, ["message"]),
  },
  {
    name: "ask_user",
    label: "Asking you a question",
    description:
      "Ask the person a question and wait for the answer. Only for a choice only they can make or a fact no tool " +
      "can find; never to confirm a step.",
    inputSchema: obj({
      question: str("A short, specific question."),
      choices: { type: "array", items: { type: "string" }, description: "Optional answers to pick from." },
    }, ["question"]),
  },
];

export const TOOL_NAMES = TOOL_DEFS.map((t) => t.name);
const BY_NAME = new Map(TOOL_DEFS.map((t) => [t.name, t]));
export const toolDef = (name) => BY_NAME.get(name) || null;

// ---- result size bounding --------------------------------------------------
// Every tool result that reaches the model is bounded, so one DOM dump or log
// cannot flood the context.
export const MAX_RESULT_CHARS = 24_000;
export const MAX_IMAGE_BASE64_CHARS = 5_500_000; // about a 4 MB image

export function boundText(value, max = MAX_RESULT_CHARS) {
  const s = typeof value === "string" ? value : safeStringify(value);
  if (s.length <= max) return s;
  return `${s.slice(0, max)}\n… [truncated: showing ${max} of ${s.length} characters; ask for less]`;
}

export function safeStringify(value) {
  const seen = new WeakSet();
  try {
    const s = JSON.stringify(value, (_k, v) => {
      if (typeof v === "bigint") return v.toString();
      if (typeof v === "object" && v !== null) {
        if (seen.has(v)) return "[Circular]";
        seen.add(v);
      }
      return v;
    }, 2);
    return s === undefined ? String(value) : s;
  } catch {
    return String(value);
  }
}
