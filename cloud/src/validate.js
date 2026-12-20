// What one step may carry, checked before anything is spent on it.
//
//   readBody(event, limits)   -> the parsed JSON body (base64 and gzip undone, sizes checked)
//   checkStep(body, limits)   -> { runId, step, model, context, input, images, kind, role }
//   checkIdeas(body)          -> the app's facts for a batch of ideas, cleaned (src/agent/ideas.js),
//                                and quick: someone is waiting for this batch
//
// A step is { runId, step, model, context, input, kind?, role? }:
//   runId    the app's id for one request (8-64 of A-Z a-z 0-9 _ -)
//   step     0, 1, 2… within that request
//   model    an id from src/agent/models.js
//   context  { target, dossier, mods }: the facts the briefing is built from
//   input    the conversation so far, in Responses form, with no instructions:
//            user and assistant messages, function calls and their outputs,
//            reasoning items. A developer or system message is refused: the
//            instructions are the server's.
//   kind     "step" (default) or "summary": older turns summarized; charged, but
//            counted apart from the step limits and capped on its own
//   role     "main" (default) or a helper's role (src/agent/instructions.js ROLES):
//            the server builds that role's fixed instructions and tools

import zlib from "node:zlib";
import { refuse } from "./errors.js";
import { modelById } from "../../src/agent/models.js";
import { ROLES } from "../../src/agent/instructions.js";
import { ideaFacts, FACT_LIMITS } from "../../src/agent/ideas.js";

const RUN_ID = /^[A-Za-z0-9_-]{8,64}$/;
const IMAGE = /^data:image\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]+$/;
const USER_PARTS = new Set(["input_text", "input_image"]);
const ASSISTANT_PARTS = new Set(["output_text", "refusal"]);

export function readBody(event, limits) {
  const L = limits.input;
  let raw = event?.body;
  if (raw == null || raw === "") throw refuse.badRequest("the step was empty.");
  // A base64 body is at most 4/3 of the bytes it carries.
  if (raw.length > (event.isBase64Encoded ? Math.ceil(L.maxRequestBytes * 4 / 3) + 4 : L.maxRequestBytes)) throw refuse.tooLarge();
  let buf = event.isBase64Encoded ? Buffer.from(raw, "base64") : Buffer.from(raw, "utf8");
  if (buf.length > L.maxRequestBytes) throw refuse.tooLarge();
  if (buf[0] === 0x1f && buf[1] === 0x8b) {
    try { buf = zlib.gunzipSync(buf, { maxOutputLength: L.maxDecompressedBytes }); }
    catch (e) {
      if (e?.code === "ERR_BUFFER_TOO_LARGE" || /maxOutputLength|buffer/i.test(e?.message || "")) throw refuse.tooLarge();
      throw refuse.badRequest("the step's compression was broken.");
    }
  }
  try { return JSON.parse(buf.toString("utf8")); }
  catch { throw refuse.badRequest("the step wasn't JSON."); }
}

/** Whether a model may be used, given the limits. Returns the model entry or throws. */
export function allowedModel(id, limits) {
  const m = typeof id === "string" ? modelById(id) : null;
  if (!m) throw refuse.unknownModel();
  if (m.available === false || !m.price) throw refuse.model(m.label);
  if (Array.isArray(limits.model.allowed) && !limits.model.allowed.includes(m.id)) throw refuse.model(m.label);
  return m;
}

export function checkStep(body, limits) {
  const L = limits.input;
  if (!body || typeof body !== "object" || Array.isArray(body)) throw refuse.badRequest("the step wasn't an object.");
  for (const k of Object.keys(body)) {
    if (!["runId", "step", "model", "context", "input", "kind", "role"].includes(k)) throw refuse.badRequest(`it has a field Morse doesn't take (${String(k).slice(0, 40)}).`);
  }
  const { runId, step, model, context = {}, input, kind = "step", role = "main" } = body;
  if (kind !== "step" && kind !== "summary") throw refuse.badRequest("the step's kind isn't one Morse takes.");
  if (role !== "main" && !Object.hasOwn(ROLES, role)) throw refuse.badRequest("the step's role isn't one Morse has.");
  if (typeof runId !== "string" || !RUN_ID.test(runId)) throw refuse.badRequest("the request id is missing.");
  if (!Number.isInteger(step) || step < 0 || step > 100_000) throw refuse.badRequest("the step number is missing.");
  allowedModel(model, limits);
  if (context === null || typeof context !== "object" || Array.isArray(context)) throw refuse.badRequest("the app's facts weren't an object.");
  if (Buffer.byteLength(JSON.stringify(context)) > L.maxContextBytes) throw refuse.tooLarge();
  if (!Array.isArray(input) || !input.length) throw refuse.badRequest("the conversation is empty.");
  if (input.length > L.maxItems) throw refuse.tooLarge();

  let chars = 0, images = 0;
  const text = (v) => {
    if (typeof v === "string") chars += v.length; else if (v != null) chars += JSON.stringify(v).length;
    if (chars > L.maxTextChars) throw refuse.tooLarge();
  };
  for (const item of input) {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw refuse.badRequest("a conversation item wasn't an object.");
    const type = item.type ?? (item.role ? "message" : undefined);
    if (type === "message") {
      if (item.role === "developer" || item.role === "system") throw refuse.badRequest("the conversation can't carry instructions.");
      if (item.role !== "user" && item.role !== "assistant") throw refuse.badRequest("a message has no known role.");
      if (typeof item.content === "string") { text(item.content); continue; }
      if (!Array.isArray(item.content)) throw refuse.badRequest("a message has no content.");
      const allowed = item.role === "user" ? USER_PARTS : ASSISTANT_PARTS;
      for (const part of item.content) {
        if (!part || !allowed.has(part.type)) throw refuse.badRequest("a message has a part Morse doesn't take.");
        if (part.type === "input_image") {
          const url = part.image_url;
          if (typeof url !== "string" || !url.startsWith("data:image/")) throw refuse.badRequest("pictures must be sent as data.");
          if (url.length > L.maxImageChars) throw refuse.imageTooLarge();
          if (!IMAGE.test(url)) throw refuse.badRequest("a picture isn't PNG, JPEG, GIF or WebP.");
          if (++images > L.maxImages) throw refuse.tooManyImages(L.maxImages);
        } else text(part.text ?? part.refusal);
      }
    } else if (type === "function_call") {
      if (typeof item.call_id !== "string" || typeof item.name !== "string") throw refuse.badRequest("a tool call has no id or name.");
      text(item.arguments);
    } else if (type === "function_call_output") {
      if (typeof item.call_id !== "string") throw refuse.badRequest("a tool result has no id.");
      if (typeof item.output !== "string") throw refuse.badRequest("a tool result isn't text.");
      text(item.output);
    } else if (type === "reasoning") {
      text(item.encrypted_content); text(item.summary);
    } else {
      throw refuse.badRequest("the conversation has an item Morse doesn't take.");
    }
  }
  return { runId, step, model, context, input, images, kind, role };
}

// A batch of ideas: { app: { name, id?, kind? }, reach?: { web, audio }, built?: [title], seen?: [idea], quick? }.
// Wrong shapes are refused; strings are then cleaned and cut (ideaFacts).
export function checkIdeas(body) {
  const L = FACT_LIMITS;
  const obj = (v) => v && typeof v === "object" && !Array.isArray(v);
  if (!obj(body)) throw refuse.badRequest("the app's facts weren't an object.");
  for (const k of Object.keys(body)) {
    if (!["app", "reach", "built", "seen", "quick"].includes(k)) throw refuse.badRequest(`it has a field Morse doesn't take (${String(k).slice(0, 40)}).`);
  }
  if (!obj(body.app) || typeof body.app.name !== "string" || !body.app.name.trim()) throw refuse.badRequest("the app has no name.");
  if (body.app.kind != null && typeof body.app.kind !== "string") throw refuse.badRequest("the app's kind isn't text.");
  if (body.app.id != null && typeof body.app.id !== "string") throw refuse.badRequest("the app's id isn't text.");
  if (body.reach != null && !obj(body.reach)) throw refuse.badRequest("what Morse can reach wasn't an object.");
  if (body.quick != null && typeof body.quick !== "boolean") throw refuse.badRequest("quick must be true or false.");
  const strings = (v, n, what) => {
    if (v == null) return;
    if (!Array.isArray(v) || v.length > n || v.some((x) => typeof x !== "string")) throw refuse.badRequest(`${what} must be a list of at most ${n} texts.`);
  };
  strings(body.built, L.built, "the features already built");
  strings(body.seen, L.seen, "the ideas already shown");
  return { ...ideaFacts(body), quick: body.quick === true };
}

export default { readBody, checkStep, checkIdeas, allowedModel };
