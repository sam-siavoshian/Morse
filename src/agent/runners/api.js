// Anthropic SDK fallback runner. When neither Claude Code nor Codex is available
// (or the person configured an API key), Morse runs the agent as a plain tool
// loop over the same morse handler table — no subprocess, no MCP server; the
// handlers are called in-process. Default model: claude-fable-5-2.
//
// This is the "simple" runner: it exposes exactly the morse tools (tools.js). It
// does not wire in the REA MCP server or workspace file tools the way the CLI
// runners do — see the report's "known gaps".

import { TOOL_DEFS } from "../tools.js";

export const name = "api";
export const DEFAULT_MODEL = "claude-fable-5-2";

export function detect({ apiKey = process.env.ANTHROPIC_API_KEY } = {}) {
  const ok = !!apiKey;
  return { name, installed: true, signedIn: ok, reason: ok ? null : "Set ANTHROPIC_API_KEY to use the API fallback, or sign in to Claude Code." };
}

const apiTools = () => TOOL_DEFS.map((t) => ({ name: t.name, description: t.description, input_schema: t.inputSchema }));

// Turn a handler result into a tool_result content array (text or image).
function toolResultContent(value) {
  if (value && value.__image) return [{ type: "image", source: { type: "base64", media_type: value.__image.mimeType, data: value.__image.data } }];
  if (value && value.__text) return [{ type: "text", text: value.__text }];
  const text = typeof value === "string" ? value : JSON.stringify(value ?? null);
  return [{ type: "text", text: text.length > 24000 ? text.slice(0, 24000) + "\n… [truncated]" : text }];
}

// Runs the loop. ctx: { handlers, deps, emit, signal, request, images, briefing,
// model, maxSteps, sdk }. Returns { done, send, cancel }. `sdk` is injectable for
// tests (a fake Anthropic client); otherwise the real SDK is loaded.
export function runApi(ctx) {
  const {
    handlers, emit, signal, request, images = [], briefing,
    model = DEFAULT_MODEL, maxSteps = 40, apiKey = process.env.ANTHROPIC_API_KEY,
  } = ctx;

  const messages = [];
  const firstContent = images.length
    ? [...images.map((i) => ({ type: "image", source: { type: "base64", media_type: i.mime || "image/png", data: i.base64 || i.data } })), { type: "text", text: request }]
    : request;
  messages.push({ role: "user", content: firstContent });

  let client = ctx.sdk || null;
  let cancelled = false;
  let pending = Promise.resolve();

  async function getClient() {
    if (client) return client;
    const Anthropic = (await import("@anthropic-ai/sdk")).default;
    client = new Anthropic({ apiKey });
    return client;
  }

  async function runTurn() {
    const sdk = await getClient();
    for (let step = 0; step < maxSteps; step++) {
      if (cancelled || signal?.aborted) break;
      let msg;
      const createArgs = { model, max_tokens: 8000, system: briefing, tools: apiTools(), messages };
      // Prefer streaming so progress is live; fall back to non-stream.
      if (typeof sdk.messages?.stream === "function") {
        const stream = sdk.messages.stream(createArgs);
        try {
          for await (const ev of stream) {
            if (ev.type === "content_block_delta" && ev.delta?.type === "text_delta" && ev.delta.text) {
              emit({ type: "progress", text: ev.delta.text, source: "assistant", partial: true });
            }
          }
        } catch (e) {
          if (cancelled) break;
          emit({ type: "error", message: e?.message || "API error" });
          return;
        }
        msg = await stream.finalMessage();
      } else {
        msg = await sdk.messages.create(createArgs);
      }
      messages.push({ role: "assistant", content: msg.content });

      const toolUses = (msg.content || []).filter((b) => b.type === "tool_use");
      for (const tu of toolUses) emit({ type: "tool", name: tu.name, id: tu.id, input: tu.input });

      if (msg.stop_reason !== "tool_use" || !toolUses.length) {
        const text = (msg.content || []).filter((b) => b.type === "text").map((b) => b.text).join("");
        emit({ type: "done", turn: text });
        return;
      }

      const results = [];
      for (const tu of toolUses) {
        let content, isError = false;
        try {
          const fn = handlers[tu.name];
          if (!fn) throw new Error(`Unknown tool: ${tu.name}`);
          content = toolResultContent(await fn(tu.input || {}));
        } catch (e) {
          content = [{ type: "text", text: e?.message || "tool error" }];
          isError = true;
        }
        results.push({ type: "tool_result", tool_use_id: tu.id, content, ...(isError ? { is_error: true } : {}) });
      }
      messages.push({ role: "user", content: results });
    }
    if (!cancelled) emit({ type: "exit", code: 0 });
  }

  // Kick off the first turn.
  pending = runTurn().catch((e) => emit({ type: "error", message: e?.message || String(e) }));

  return {
    done: pending,
    send(text) {
      messages.push({ role: "user", content: String(text) });
      pending = pending.then(() => runTurn()).catch((e) => emit({ type: "error", message: e?.message || String(e) }));
      return pending;
    },
    cancel() { cancelled = true; emit({ type: "error", message: "Cancelled." }); emit({ type: "exit", code: null, reason: "abort" }); },
  };
}

export default { name, detect, runApi, DEFAULT_MODEL };
