// The API fallback: when no agent CLI is usable but an Anthropic API key is set,
// Morse runs the tool loop itself over the same `morse` handler table, in
// process (no subprocess, no MCP server, no bridge).
//
// Tools: the `morse` tools plus three file tools confined to the session
// workspace (so the agent can write a backend feature folder). Known gap: the
// `rea` MCP server is not wired in here, so the agent has only the dossier and
// the adapters' inspect tools to understand the app.
//
// runApi(ctx) -> Promise<{ messages, summary }>   the whole conversation (for the
//   next turn) and the final text; runAgent emits `done` once it has saved them.
//   ctx: { handlers, workspace, briefing, request, images, history?, model?,
//          apiKey?, sdk?, signal?, emit, maxSteps? }

import path from "node:path";
import { promises as fs } from "node:fs";
import { TOOL_DEFS, boundText } from "../tools.js";
import { inWorkspace, ToolError } from "../bridge.js";
import { skillsText } from "../skills/index.js";

export const name = "api";
export const DEFAULT_MODEL = "claude-opus-5-5";
const MAX_FILE = 1024 * 1024;

export async function detect({ apiKey = process.env.ANTHROPIC_API_KEY } = {}) {
  const ok = !!apiKey;
  return { name, installed: true, signedIn: ok, reason: ok ? null : "Set ANTHROPIC_API_KEY to use the API fallback." };
}

export const FILE_TOOLS = [
  {
    name: "workspace_list",
    description: "List files under a folder of your workspace (default: its root).",
    inputSchema: { type: "object", properties: { dir: { type: "string" } }, additionalProperties: false },
  },
  {
    name: "workspace_read",
    description: "Read a text file from your workspace.",
    inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"], additionalProperties: false },
  },
  {
    name: "workspace_write",
    description: "Create or replace a text file in your workspace (folders are created). Use it to write backend feature folders.",
    inputSchema: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"], additionalProperties: false },
  },
];

export function fileHandlers(workspace) {
  return {
    async workspace_list({ dir = "." } = {}) {
      const root = inWorkspace(workspace, dir);
      const out = [];
      const walk = async (d) => {
        for (const e of await fs.readdir(d, { withFileTypes: true }).catch(() => [])) {
          const p = path.join(d, e.name);
          if (e.isDirectory()) await walk(p);
          else out.push(path.relative(workspace, p));
          if (out.length >= 500) return;
        }
      };
      await walk(root);
      return out;
    },
    async workspace_read({ path: p } = {}) {
      const abs = inWorkspace(workspace, p);
      const st = await fs.stat(abs).catch(() => null);
      if (!st?.isFile()) throw new ToolError(`No file ${p} in your workspace.`);
      if (st.size > MAX_FILE) throw new ToolError(`${p} is larger than 1 MB.`);
      return fs.readFile(abs, "utf8");
    },
    async workspace_write({ path: p, content } = {}) {
      const abs = inWorkspace(workspace, p);
      if (abs === path.resolve(workspace)) throw new ToolError("Give a file path, not the workspace itself.");
      const text = String(content ?? "");
      if (text.length > MAX_FILE) throw new ToolError("Files are limited to 1 MB.");
      await fs.mkdir(path.dirname(abs), { recursive: true });
      await fs.writeFile(abs, text);
      return { written: p, bytes: Buffer.byteLength(text) };
    },
  };
}

function resultContent(value) {
  if (value && typeof value === "object" && value.__image) {
    return [{ type: "image", source: { type: "base64", media_type: value.__image.mimeType, data: value.__image.data } }];
  }
  return [{ type: "text", text: boundText(value === undefined ? null : value) }];
}

export async function runApi(ctx) {
  const { handlers, workspace, briefing, request, images = [], history = [], model = DEFAULT_MODEL, signal, emit, maxSteps = 60 } = ctx;
  const all = { ...handlers, ...fileHandlers(workspace) };
  const tools = [...TOOL_DEFS, ...FILE_TOOLS].map((t) => ({ name: t.name, description: t.description, input_schema: t.inputSchema }));
  const sdk = ctx.sdk || new (await import("@anthropic-ai/sdk")).default({ apiKey: ctx.apiKey || process.env.ANTHROPIC_API_KEY });

  // This runner has no reliable file workspace to point the model at, so the
  // skills ride in the system prompt alongside the briefing (the single source
  // of truth is src/agent/skills). placeReference also drops the files in the
  // workspace, which this runner's workspace_read can reach as a fallback.
  const system = `${briefing}\n\n${skillsText()}`;

  const messages = [...history];
  const first = images.map((i) => ({ type: "image", source: { type: "base64", media_type: i.mime, data: i.base64 } }));
  messages.push({ role: "user", content: first.length ? [...first, { type: "text", text: request }] : request });

  for (let step = 0; step < maxSteps; step++) {
    if (signal?.aborted) throw new Error("Cancelled.");
    const params = { model, max_tokens: 64000, system, tools, messages };
    const msg = typeof sdk.messages.stream === "function"
      ? await sdk.messages.stream(params, { signal }).finalMessage()
      : await sdk.messages.create(params, { signal });
    messages.push({ role: "assistant", content: msg.content });

    if (msg.stop_reason === "refusal") throw new Error("The model declined this request.");
    const uses = msg.content.filter((b) => b.type === "tool_use");
    if (msg.stop_reason !== "tool_use" || !uses.length) {
      if (msg.stop_reason === "max_tokens") throw new Error("The model ran out of room for its reply.");
      return { messages, summary: msg.content.filter((b) => b.type === "text").map((b) => b.text).join("").trim() };
    }

    for (const u of uses) emit({ type: "tool", name: u.name, input: u.input });
    // Parallel calls run together; every result goes back in one message.
    const results = await Promise.all(uses.map(async (u) => {
      try {
        const fn = Object.hasOwn(all, u.name) ? all[u.name] : null;
        if (!fn) throw new ToolError(`Unknown tool: ${u.name}`);
        return { type: "tool_result", tool_use_id: u.id, content: resultContent(await fn(u.input || {})) };
      } catch (e) {
        return { type: "tool_result", tool_use_id: u.id, content: [{ type: "text", text: e?.message || String(e) }], is_error: true };
      }
    }));
    // Near the end of the budget, say so (see budgetNote).
    const left = maxSteps - step - 1;
    messages.push({ role: "user", content: left === wrapUpAt(maxSteps) ? [...results, { type: "text", text: budgetNote(left) }] : results });
  }
  throw new Error(`The agent used all ${maxSteps} steps without finishing.`);
}

// When, and what, to tell the agent about its remaining steps. Seen for real: a
// run spent its last steps on extras and ended with "used all 60 steps" although
// its feature already worked.
export const wrapUpAt = (maxSteps) => Math.max(2, Math.min(10, Math.floor(maxSteps / 6)));
export const budgetNote = (left) =>
  `[Morse] ${left} steps are left in this run. Stop exploring and adding extras now: make sure the preview you want the person to keep is applied (mod_preview with all its parts) and works, then end with your short summary. If it doesn't work yet, say plainly what is missing.`;

export default { name, detect, runApi, DEFAULT_MODEL };
