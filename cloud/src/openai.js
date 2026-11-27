// One model step on a Responses API (OpenAI's, or Abliteration's copy of it at
// https://api.abliteration.ai/v1), with the server's key for that maker.
//
//   const respond = createResponder({ apiKey, baseUrl?, fetch? })
//   await respond(body, { timeoutMs }) -> the Responses API's answer
//   throws refuse.modelFailed() / refuse.modelTimeout(); err.cause has the detail for the log

import { refuse } from "./errors.js";

export function createResponder({ apiKey, baseUrl = "https://api.openai.com/v1", fetch: f = globalThis.fetch }) {
  if (!apiKey) throw new Error("createResponder needs the model maker's API key.");
  const url = `${baseUrl.replace(/\/+$/, "")}/responses`;

  return async function respond(body, { timeoutMs = 840_000 } = {}) {
    let res, text;
    try {
      res = await f(url, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      text = await res.text();
    } catch (e) {
      const err = e?.name === "TimeoutError" ? refuse.modelTimeout() : refuse.modelFailed();
      err.cause = { kind: e?.name || "fetch", message: String(e?.message || e).slice(0, 200) };
      throw err;
    }
    let data = null;
    try { data = JSON.parse(text); } catch {}
    if (!res.ok || !data || data.error) {
      // 400: the model's maker couldn't take this conversation; trying again won't help.
      const err = res.status === 400 ? refuse.modelRejected() : refuse.modelFailed();
      // OpenAI's error type and code only: never the request, never the message text in full.
      err.cause = { kind: "openai", status: res.status, type: data?.error?.type || null, code: data?.error?.code || null };
      throw err;
    }
    return data;
  };
}

export default createResponder;
