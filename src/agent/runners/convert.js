// Between the agent framework's conversation (@strands-agents/sdk messages)
// and the Responses API shape Morse's server and OpenAI take, in both
// directions, and the migration of conversations saved by earlier versions.
//
//   messagesToResponses(messages, { modelId })  → Responses `input` items
//   outputToEvents(output, { status, usage, modelId }) → model stream events
//   responsesToMessages(input)                   → MessageData[] (an old saved conversation)
//   repairMessages(messages)                     → MessageData[] every tool call answered
//
// Encrypted reasoning items are kept on a reasoning block's providerData
// ({ provider: "morse", modelId, data: { id, encrypted_content, summary } })
// and sent back only to the model that made them (another model can't read them).

export const REASONING_PROVIDER = "morse";
const NOT_RUN = "Not run: the request stopped before this call ran.";
const IMAGE_FORMATS = new Set(["png", "jpeg", "gif", "webp"]);

// ---------------------------------------------------------------- blocks, either class or JSON form

// A block as { kind, ...fields }, whether it is a class instance (`type: "textBlock"`) or its JSON (`{ text }`).
function blockOf(b) {
  if (!b || typeof b !== "object") return { kind: "unknown" };
  switch (b.type) {
    case "textBlock": return { kind: "text", text: b.text };
    case "summaryBlock": return { kind: "text", text: b.text };
    case "imageBlock": return { kind: "image", image: b };
    case "toolUseBlock": return { kind: "toolUse", name: b.name, toolUseId: b.toolUseId, input: b.input };
    case "toolResultBlock": return { kind: "toolResult", toolUseId: b.toolUseId, status: b.status, content: b.content || [] };
    case "reasoningBlock": return { kind: "reasoning", providerData: b.providerData, text: b.text };
    case "jsonBlock": return { kind: "json", json: b.json };
    case "cachePointBlock": return { kind: "skip" };
    default: break;
  }
  if (typeof b.text === "string" && Object.keys(b).length <= 2) return { kind: "text", text: b.text };
  if (b.summary && typeof b.summary.text === "string") return { kind: "text", text: b.summary.text };
  if (b.image) return { kind: "image", image: b.image };
  if (b.toolUse) return { kind: "toolUse", ...b.toolUse };
  if (b.toolResult) return { kind: "toolResult", ...b.toolResult, content: b.toolResult.content || [] };
  if (b.reasoning) return { kind: "reasoning", providerData: b.reasoning.providerData, text: b.reasoning.text };
  if (b.json !== undefined) return { kind: "json", json: b.json };
  if (typeof b.text === "string") return { kind: "text", text: b.text };
  return { kind: "unknown" };
}

function imageUrl(img) {
  const format = String(img?.format || "png").toLowerCase();
  const src = img?.source || {};
  if (typeof src.url === "string") return src.url;
  let bytes = src.bytes;
  if (typeof bytes === "string") return `data:image/${format};base64,${bytes}`;  // JSON form keeps base64
  if (bytes instanceof Uint8Array) return `data:image/${format};base64,${Buffer.from(bytes).toString("base64")}`;
  return null;
}

/** An ImageBlock's data from a data: URL, or null. */
export function imageData(url) {
  const m = /^data:image\/([a-z0-9.+-]+);base64,([A-Za-z0-9+/=]+)$/i.exec(String(url || ""));
  if (!m) return null;
  const format = m[1].toLowerCase() === "jpg" ? "jpeg" : m[1].toLowerCase();
  if (!IMAGE_FORMATS.has(format)) return null;
  return { image: { format, source: { bytes: m[2] } } };
}

const stringify = (v) => { try { return typeof v === "string" ? v : JSON.stringify(v); } catch { return String(v); } };

// ---------------------------------------------------------------- messages → Responses input

export function messagesToResponses(messages, { modelId } = {}) {
  const out = [];
  for (const m of messages || []) {
    const role = m?.role;
    const blocks = (m?.content || []).map(blockOf);
    if (role === "assistant") {
      let text = [];
      // As OpenAI returned it (a "message" output item), so it is replayed the way the loop always did.
      const flushText = () => { if (text.length) { out.push({ type: "message", role: "assistant", content: text.map((t) => ({ type: "output_text", text: t })) }); text = []; } };
      for (const b of blocks) {
        if (b.kind === "text" && b.text) text.push(b.text);
        else if (b.kind === "toolUse") { flushText(); out.push({ type: "function_call", call_id: b.toolUseId, name: b.name, arguments: stringify(b.input ?? {}) }); }
        else if (b.kind === "reasoning") {
          flushText();
          const pd = b.providerData;
          // Reasoning goes back as it came (as the loop always replayed it), and only to the model that wrote it.
          if (pd?.provider === REASONING_PROVIDER && (pd.data?.encrypted_content || pd.data?.id) && (pd.modelId == null || pd.modelId === modelId)) {
            out.push({ type: "reasoning", ...(pd.data.id && { id: pd.data.id }), ...(pd.data.encrypted_content && { encrypted_content: pd.data.encrypted_content }), summary: Array.isArray(pd.data.summary) ? pd.data.summary : [] });
          }
        }
      }
      flushText();
      continue;
    }
    // user: tool results first (each answers a call), then pictures they carried, then the person's words.
    const outputs = [], parts = [], resultImages = [];
    for (const b of blocks) {
      if (b.kind === "toolResult") {
        const texts = [];
        for (const c of (b.content || []).map(blockOf)) {
          if (c.kind === "text") texts.push(c.text);
          else if (c.kind === "json") texts.push(stringify(c.json));
          else if (c.kind === "image") { const u = imageUrl(c.image); if (u) resultImages.push({ type: "input_image", image_url: u }); }
        }
        outputs.push({ type: "function_call_output", call_id: b.toolUseId, output: texts.join("\n") || (resultImages.length ? "The picture follows." : "") });
      } else if (b.kind === "text" && b.text) parts.push({ type: "input_text", text: b.text });
      else if (b.kind === "image") { const u = imageUrl(b.image); if (u) parts.push({ type: "input_image", image_url: u }); }
    }
    out.push(...outputs);
    if (resultImages.length || parts.length) out.push({ role: "user", content: [...resultImages, ...parts] });
  }
  return out;
}

// ---------------------------------------------------------------- Responses output → model stream events

export function outputToEvents(output, { status, usage, modelId } = {}) {
  const ev = [{ type: "modelMessageStartEvent", role: "assistant" }];
  let calls = 0;
  for (const item of Array.isArray(output) ? output : []) {
    if (item?.type === "reasoning") {
      if (!item.encrypted_content && !item.id) continue;
      ev.push({ type: "modelContentBlockDeltaEvent", delta: { type: "reasoningContentDelta", providerData: { provider: REASONING_PROVIDER, modelId, data: { id: item.id, encrypted_content: item.encrypted_content, summary: item.summary || [] } } } });
      ev.push({ type: "modelContentBlockStopEvent" });
    } else if (item?.type === "message" || item?.role === "assistant") {
      const text = (item.content || []).filter((c) => c?.type === "output_text").map((c) => c.text).join("");
      if (!text) continue;
      ev.push({ type: "modelContentBlockDeltaEvent", delta: { type: "textDelta", text } });
      ev.push({ type: "modelContentBlockStopEvent" });
    } else if (item?.type === "function_call") {
      calls++;
      ev.push({ type: "modelContentBlockStartEvent", start: { type: "toolUseStart", name: item.name, toolUseId: item.call_id } });
      ev.push({ type: "modelContentBlockDeltaEvent", delta: { type: "toolUseInputDelta", input: item.arguments || "{}" } });
      ev.push({ type: "modelContentBlockStopEvent" });
    }
  }
  const stopReason = calls ? "toolUse" : status === "incomplete" ? "maxTokens" : "endTurn";
  ev.push({ type: "modelMessageStopEvent", stopReason });
  const u = usage || {};
  const inputTokens = u.inputTokens || 0, outputTokens = u.outputTokens || 0;
  ev.push({ type: "modelMetadataEvent", usage: { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens, ...(u.cachedTokens && { cacheReadInputTokens: u.cachedTokens }) } });
  return ev;
}

// ---------------------------------------------------------------- old saved conversations

/** A conversation saved in Responses form by earlier versions, as messages. */
export function responsesToMessages(input) {
  const msgs = [];
  const push = (role, block) => {
    const last = msgs.at(-1);
    if (last && last.role === role) last.content.push(block);
    else msgs.push({ role, content: [block] });
  };
  for (const item of Array.isArray(input) ? input : []) {
    if (!item || typeof item !== "object") continue;
    if (item.role === "developer" || item.role === "system") continue;
    if (item.type === "function_call") { let args = {}; try { args = item.arguments ? JSON.parse(item.arguments) : {}; } catch {} push("assistant", { toolUse: { name: item.name, toolUseId: item.call_id, input: args } }); continue; }
    if (item.type === "reasoning") { if (item.encrypted_content || item.id) push("assistant", { reasoning: { providerData: { provider: REASONING_PROVIDER, modelId: null, data: { id: item.id, encrypted_content: item.encrypted_content, summary: item.summary || [] } } } }); continue; }
    if (item.type === "function_call_output") { push("user", { toolResult: { toolUseId: item.call_id, status: "success", content: [{ text: String(item.output ?? "") }] } }); continue; }
    if (item.role === "assistant") {
      for (const c of item.content || []) if ((c?.type === "output_text" || c?.type === "input_text") && c.text) push("assistant", { text: c.text });
      continue;
    }
    if (item.role === "user") {
      for (const c of Array.isArray(item.content) ? item.content : [{ type: "input_text", text: String(item.content ?? "") }]) {
        if (c?.type === "input_text" && c.text) push("user", { text: c.text });
        else if (c?.type === "input_image") { const img = imageData(c.image_url); if (img) push("user", img); }
      }
    }
  }
  return repairMessages(msgs);
}

/**
 * Every tool call answered: a run stopped between a call and its result leaves
 * a call with no answer, which the model refuses. Missing answers become a short
 * "not run" result; results for calls that aren't there are dropped.
 */
export function repairMessages(messages) {
  const out = [];
  const list = (Array.isArray(messages) ? messages : []).map((m) => (typeof m?.toJSON === "function" ? m.toJSON() : m));
  for (let i = 0; i < list.length; i++) {
    const m = list[i];
    if (!m || !Array.isArray(m.content)) continue;
    const calls = m.role === "assistant" ? m.content.map(blockOf).filter((b) => b.kind === "toolUse").map((b) => b.toolUseId) : [];
    if (m.role === "user") {
      const prev = out.at(-1);
      const asked = new Set(prev?.role === "assistant" ? prev.content.map(blockOf).filter((b) => b.kind === "toolUse").map((b) => b.toolUseId) : []);
      const content = m.content.filter((c) => { const b = blockOf(c); return b.kind !== "toolResult" || asked.has(b.toolUseId); });
      if (content.length) out.push({ ...m, content });
      continue;
    }
    out.push(m);
    if (!calls.length) continue;
    const next = list[i + 1];
    const answered = new Set(next?.role === "user" ? next.content.map(blockOf).filter((b) => b.kind === "toolResult").map((b) => b.toolUseId) : []);
    const missing = calls.filter((id) => !answered.has(id));
    if (!missing.length) continue;
    const fill = missing.map((id) => ({ toolResult: { toolUseId: id, status: "error", content: [{ text: NOT_RUN }] } }));
    if (next?.role === "user") list[i + 1] = { ...next, content: [...fill, ...next.content] };
    else out.push({ role: "user", content: fill });
  }
  // The person speaks first: a conversation can't open with the model's reply.
  while (out.length && out[0].role !== "user") out.shift();
  return out;
}
