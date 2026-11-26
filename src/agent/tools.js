// The closed set of tools the Morse agent gets, exactly as ARCHITECTURE.md lists
// them. This module is pure data + tiny helpers: it is imported by the `morse`
// MCP server (to answer tools/list), by the service (to build the handler
// table), and by the runners (to allow exactly these tool names). It must not
// import anything from the service's own areas.
//
// Each entry: { name, description (model-facing), inputSchema (JSON Schema),
// image? }. `image: true` marks a tool whose result is returned as MCP image
// content rather than JSON text (screenshot).

export const TOOL_DEFS = [
  {
    name: "target_info",
    description:
      "Facts about the app you are changing: name, kind (electron/native/browser…), " +
      "version, process ids, platform/arch, and which adapters (web/native/ui) can " +
      "operate on it and why not. Call this first to decide your approach.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "dossier",
    description:
      "What REA has already learned about this app version: a summary, its " +
      "components/runtimes, a JS map (modules, IPC, bridges, routes, commands) for " +
      "web apps, a native map (exports, imports, classes, hookable candidates) for " +
      "native apps, the evidence behind each claim, and REA's stated limits. For a " +
      "deeper or more specific question, use the `rea` tools directly.",
    inputSchema: {
      type: "object",
      properties: {
        section: {
          type: "string",
          enum: ["summary", "components", "js", "native", "evidence", "limits", "all"],
          description: "Which part of the dossier to return. Defaults to a compact summary.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "web_inspect",
    description:
      "Read live state from the app's Chromium renderer: query the DOM, computed " +
      "styles, the element at a point, framework state, or loaded scripts. Read-only. " +
      "Use it to understand the page and to verify a change did what you intended.",
    inputSchema: {
      type: "object",
      properties: {
        selector: { type: "string", description: "A CSS selector to inspect." },
        at: {
          type: "object",
          description: "Inspect the element at a viewport point.",
          properties: { x: { type: "number" }, y: { type: "number" } },
          required: ["x", "y"],
          additionalProperties: false,
        },
        fields: {
          type: "array",
          items: { type: "string" },
          description: "Which facets to return (e.g. text, html, styles, rect, attributes).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "web_eval",
    description:
      "Evaluate a JavaScript expression in the app's renderer and return its value " +
      "(JSON-serialised). For reading structure and trying things out while you work. " +
      "A change you want to keep must go through `mod_preview`, not here — code run " +
      "with web_eval is not part of the mod and is not saved.",
    inputSchema: {
      type: "object",
      properties: {
        expression: { type: "string", description: "A JS expression to evaluate in the page." },
        awaitPromise: { type: "boolean", description: "Await the result if it is a promise." },
      },
      required: ["expression"],
      additionalProperties: false,
    },
  },
  {
    name: "native_inspect",
    description:
      "Read from the running native process through the native adapter: resolve a " +
      "symbol, read memory at an address, list a module's exports, or read the value a " +
      "function returns while it runs. Read-only. Pair it with the dossier's native " +
      "candidates to find what to hook.",
    inputSchema: {
      type: "object",
      properties: {
        symbol: { type: "string", description: "A symbol/export name to resolve or read." },
        module: { type: "string", description: "Module name to scope the query." },
        address: { type: "string", description: "Hex address to read from." },
        read: { type: "string", enum: ["exports", "value", "memory"], description: "What to read." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "native_hook",
    description:
      "Install a live, revertible hook in the native process to observe or replace a " +
      "function, via Frida through the native adapter. Prefer `observe` (read-only) " +
      "first to confirm you have the right function; use `replace` to change behaviour. " +
      "Every hook is try/caught and reverts cleanly. Target a function by export, by " +
      "byte signature (for stripped builds), or by module+offset. This installs the " +
      "hook live; save it with `mod_save` to keep it.",
    inputSchema: {
      type: "object",
      properties: {
        target: {
          type: "object",
          description: "Which function to hook.",
          properties: {
            kind: { type: "string", enum: ["export", "signature", "offset"] },
            module: { type: "string" },
            symbol: { type: "string" },
            signature: { type: "string", description: "IDA/x64dbg byte pattern, e.g. '48 8B ?? E8'." },
            offset: { type: "string", description: "Hex offset from the module base." },
          },
          required: ["kind"],
          additionalProperties: true,
        },
        action: {
          type: "object",
          description: "What to do at the hook.",
          properties: {
            kind: { type: "string", enum: ["observe", "replace"] },
            onEnter: { type: "string", description: "Frida JS run on entry (observe)." },
            onLeave: { type: "string", description: "Frida JS run on return (observe)." },
            replacement: { type: "string", description: "Frida JS implementation (replace)." },
          },
          required: ["kind"],
          additionalProperties: true,
        },
      },
      required: ["target", "action"],
      additionalProperties: false,
    },
  },
  {
    name: "ui_tree",
    description:
      "Read the OS accessibility tree of the target window: roles, labels, values and " +
      "bounds of its controls. Works on any app, native or web. The fallback way to " +
      "understand and locate UI when the web and native adapters cannot reach it.",
    inputSchema: {
      type: "object",
      properties: {
        role: { type: "string", description: "Filter to elements of this accessibility role." },
        query: { type: "string", description: "Match elements whose label/value contains this text." },
        depth: { type: "integer", description: "How many levels deep to return." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "ui_act",
    description:
      "Drive the target's UI through the accessibility layer: press a control, set a " +
      "field's value, focus or scroll an element. Use element ids from `ui_tree`. This " +
      "automates the real UI; it is the write path when neither web nor native fits.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["press", "setValue", "focus", "scroll"], description: "What to do." },
        element: { type: "string", description: "Element id from ui_tree." },
        value: { type: "string", description: "Value for setValue." },
      },
      required: ["action", "element"],
      additionalProperties: false,
    },
  },
  {
    name: "screenshot",
    description:
      "Capture what the target window looks like right now, as an image. Use it to see " +
      "the app before you change it and to confirm a change looks right.",
    inputSchema: {
      type: "object",
      properties: {
        region: {
          type: "string",
          enum: ["window", "full"],
          description: "The target window (default) or the whole screen.",
        },
      },
      additionalProperties: false,
    },
    image: true,
  },
  {
    name: "backend_deploy_feature",
    description:
      "Deploy a server-side feature to the local Morse Backend (127.0.0.1 only). Write " +
      "the feature into a folder in your workspace first — a feature.json (id, title, " +
      "routes, permissions: outbound hosts, secrets, limits) and a handler module — " +
      "then point this at that folder. This is how a mod gets a capability the app's " +
      "own backend does not have; it never touches the app's own backend. Returns the " +
      "feature id and its local URL.",
    inputSchema: {
      type: "object",
      properties: {
        dir: { type: "string", description: "Path to the feature folder, relative to your workspace." },
      },
      required: ["dir"],
      additionalProperties: false,
    },
  },
  {
    name: "backend_call",
    description:
      "Call a route on a feature you deployed to the Morse Backend, to test it end to " +
      "end. The bearer token is added for you. Returns status and body (bounded).",
    inputSchema: {
      type: "object",
      properties: {
        feature: { type: "string", description: "Feature id." },
        method: { type: "string", description: "HTTP method (GET, POST, …)." },
        path: { type: "string", description: "Path under the feature, e.g. /summarise." },
        body: { description: "Request body (JSON value or string)." },
        headers: { type: "object", description: "Extra request headers." },
      },
      required: ["feature", "path"],
      additionalProperties: false,
    },
  },
  {
    name: "backend_logs",
    description: "Recent log lines from a Morse Backend feature, to debug it. Bounded.",
    inputSchema: {
      type: "object",
      properties: {
        feature: { type: "string", description: "Feature id." },
        limit: { type: "integer", description: "How many recent lines (default 50)." },
      },
      required: ["feature"],
      additionalProperties: false,
    },
  },
  {
    name: "mod_preview",
    description:
      "Apply your change to the running app live, without saving it, so you and the " +
      "person can see it. Pass the mod's parts (web css/js, native hook, ui overlay/" +
      "automation, backend feature reference). Applies transactionally — all parts or " +
      "none — and returns a handle you can revert. This is how every keep-able change " +
      "is shown; do not change the app by any other path.",
    inputSchema: {
      type: "object",
      properties: {
        parts: {
          type: "array",
          description: "The mod parts to apply.",
          items: {
            type: "object",
            properties: {
              kind: { type: "string", enum: ["web", "native", "ui", "backend"] },
              css: { type: "string" },
              js: { type: "string" },
              where: { type: "string" },
              target: { type: "object", additionalProperties: true },
              action: { type: "object", additionalProperties: true },
              overlay: { type: "object", additionalProperties: true },
              automation: { type: "object", additionalProperties: true },
              feature: { type: "string" },
            },
            required: ["kind"],
            additionalProperties: true,
          },
        },
      },
      required: ["parts"],
      additionalProperties: false,
    },
  },
  {
    name: "mod_revert",
    description:
      "Undo a live preview, returning the app to exactly how it was. Pass the handle " +
      "from `mod_preview`.",
    inputSchema: {
      type: "object",
      properties: { handle: { type: "string", description: "The handle mod_preview returned." } },
      required: ["handle"],
      additionalProperties: false,
    },
  },
  {
    name: "mod_save",
    description:
      "Save the current change as a mod the person keeps, so it comes back whenever " +
      "this app runs. Call it only after a preview that works and the person wants " +
      "kept. Give it a short title and the parts (usually the ones you previewed).",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "A short, plain title for the mod." },
        parts: { type: "array", items: { type: "object", additionalProperties: true }, description: "The mod parts to save." },
        handle: { type: "string", description: "Optionally, the preview handle to save as-is." },
      },
      required: ["title"],
      additionalProperties: false,
    },
  },
  {
    name: "report",
    description:
      "Post one short, plain progress line to the person watching in the overlay (e.g. " +
      "'Found the feed component', 'Previewing the change'). Use it often; keep each " +
      "line to a sentence. This is how the person follows what you are doing.",
    inputSchema: {
      type: "object",
      properties: { message: { type: "string", description: "One short progress line." } },
      required: ["message"],
      additionalProperties: false,
    },
  },
  {
    name: "ask_user",
    description:
      "Ask the person a question and wait for their answer. Use it only when you are " +
      "truly blocked — a real choice only they can make, or missing information you " +
      "cannot discover with your other tools. Do not use it to confirm obvious steps.",
    inputSchema: {
      type: "object",
      properties: {
        question: { type: "string", description: "A short, specific question." },
        choices: { type: "array", items: { type: "string" }, description: "Optional answer choices." },
      },
      required: ["question"],
      additionalProperties: false,
    },
  },
];

export const TOOL_NAMES = TOOL_DEFS.map((t) => t.name);
const BY_NAME = new Map(TOOL_DEFS.map((t) => [t.name, t]));
export const toolDef = (name) => BY_NAME.get(name) || null;

// Fully-qualified names the agent CLI must allow for the `morse` server.
export const allowedMorseTools = () => TOOL_NAMES.map((n) => `mcp__morse__${n}`);

// ---- Result size bounding -------------------------------------------------
// Every tool result crossing into the model is bounded so one huge DOM dump or
// log can't blow the context. Text is truncated with a visible note; the caller
// decides the cap.
export const MAX_RESULT_CHARS = 24_000;
export const MAX_IMAGE_BYTES = 4_000_000; // ~5.3MB base64

export function boundText(value, max = MAX_RESULT_CHARS) {
  const s = typeof value === "string" ? value : safeStringify(value);
  if (s.length <= max) return { text: s, truncated: false };
  const head = s.slice(0, max);
  return {
    text: head + `\n… [truncated ${s.length - max} of ${s.length} characters]`,
    truncated: true,
  };
}

export function safeStringify(value) {
  const seen = new WeakSet();
  try {
    return JSON.stringify(
      value,
      (_k, v) => {
        if (typeof v === "bigint") return v.toString();
        if (typeof v === "object" && v !== null) {
          if (seen.has(v)) return "[Circular]";
          seen.add(v);
        }
        return v;
      },
      2,
    ) ?? String(value);
  } catch {
    return String(value);
  }
}
