// The app's own endpoints, as it calls them: a recorder on one page's
// debugging session (the Network domain) that groups every request the app's
// code makes (fetch, XHR, WebSocket, EventSource, beacons) by method and URL
// pattern, with the shape of what goes out and comes back, how it signs in,
// and the code that sent it. This is what the agent reads to know which
// endpoints the app already has, which component calls each one, and where a
// new endpoint on the Morse Backend fits next to them.
//
// Read-only, and it keeps no values: a body becomes its shape (keys and value
// types), a query its key names, headers their names. Tokens, cookies,
// messages and other personal data never leave the page's session.

const API_TYPES = new Set(["Fetch", "XHR", "WebSocket", "EventSource", "Ping", "Other"]);
const MAX_GROUPS = 300;
const MAX_BODY_BYTES = 512 * 1024;
const MAX_INITIATORS = 3;
const MAX_KEYS = 40;
const MAX_DEPTH = 4;
const MAX_LIVE = 2000; // requests in flight we keep track of

// ---- URL patterns ---------------------------------------------------------------

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX = /^[0-9a-f]{12,}$/i;
const NUM = /^\d+$/;
const EMAIL = /^[^@/\s]+@[^@/\s]+\.[^@/\s]+$/;

// One path segment as a pattern piece: ids become placeholders, words stay.
export function segmentPattern(seg) {
  let s;
  try { s = decodeURIComponent(seg); } catch { s = seg; }
  if (!s) return s;
  if (NUM.test(s)) return ":n";
  if (UUID.test(s)) return ":uuid";
  if (EMAIL.test(s)) return ":email";
  if (HEX.test(s) && /\d/.test(s)) return ":hex";
  // A token-like run: long, mixed letters and digits, no separators (base62
  // ids such as Spotify's 22-character track ids, Slack's C0123ABCD channels).
  if (/^[A-Za-z0-9_-]{8,}$/.test(s) && /\d/.test(s) && /[A-Za-z]/.test(s) && !/^[a-z]+[-_]?v?\d{1,2}$/i.test(s)) return ":id";
  // A word followed by a version or id with a colon (spotify:track:abc...).
  if (/^[a-z]+:[a-z]+:[A-Za-z0-9]{10,}$/i.test(s)) return s.split(":").slice(0, 2).join(":") + ":id";
  return seg;
}

// { origin, path, pattern, query: [names] } for a request URL. Data and blob
// URLs and anything that isn't a URL give null.
export function urlPattern(url) {
  let u;
  try { u = new URL(url); } catch { return null; }
  if (!/^(https?|wss?):$/.test(u.protocol)) return null;
  const pattern = u.pathname.split("/").map(segmentPattern).join("/") || "/";
  return { origin: u.origin, path: u.pathname, pattern, query: [...new Set([...u.searchParams.keys()])].sort() };
}

// ---- shapes -----------------------------------------------------------------------

const ISO_DATE = /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/;

// The shape of a JSON value: the same structure with each value replaced by
// its type. Strings get a little more ("date", "url") because that is what a
// matching endpoint needs to produce; never the value itself.
export function shapeOf(v, depth = 0) {
  if (v === null) return "null";
  if (Array.isArray(v)) {
    if (!v.length) return [];
    if (depth >= MAX_DEPTH) return ["…"];
    let s;
    for (const x of v.slice(0, 5)) s = s === undefined ? shapeOf(x, depth + 1) : mergeShape(s, shapeOf(x, depth + 1));
    return [s];
  }
  switch (typeof v) {
    case "string": return ISO_DATE.test(v) ? "date" : /^(https?|wss?):\/\//.test(v) ? "url" : "string";
    case "number": return Number.isInteger(v) ? "integer" : "number";
    case "boolean": return "boolean";
    case "object": {
      if (depth >= MAX_DEPTH) return "{…}";
      const out = {};
      const keys = Object.keys(v);
      for (const k of keys.slice(0, MAX_KEYS)) out[k] = shapeOf(v[k], depth + 1);
      if (keys.length > MAX_KEYS) out["…"] = `${keys.length - MAX_KEYS} more keys`;
      return out;
    }
    default: return typeof v;
  }
}

// Two shapes of the same endpoint as one: object keys are united (a key only
// one sample had stays), differing types are joined ("string|null").
export function mergeShape(a, b) {
  if (a === undefined) return b;
  if (b === undefined) return a;
  if (Array.isArray(a) && Array.isArray(b)) return a.length && b.length ? [mergeShape(a[0], b[0])] : (a.length ? a : b);
  const ao = a && typeof a === "object" && !Array.isArray(a), bo = b && typeof b === "object" && !Array.isArray(b);
  if (ao && bo) {
    const out = { ...a };
    for (const [k, v] of Object.entries(b)) out[k] = k in out ? mergeShape(out[k], v) : v;
    return out;
  }
  if (typeof a === "string" && typeof b === "string") {
    const set = new Set([...a.split("|"), ...b.split("|")]);
    return [...set].sort().join("|");
  }
  return JSON.stringify(a) === JSON.stringify(b) ? a : "mixed";
}

// What a body (request or response, or a socket message) looks like: its
// shape when it is JSON, its field names when it is a form, else its kind.
export function bodyShape(text, contentType = "") {
  if (text == null || text === "") return null;
  const t = String(text);
  if (/json/i.test(contentType) || /^\s*[[{]/.test(t)) {
    try { return { json: shapeOf(JSON.parse(t)) }; } catch {}
  }
  if (/x-www-form-urlencoded/i.test(contentType) || /^[\w.%-]+=[^&]*(&[\w.%-]+=[^&]*)*$/.test(t)) {
    try { return { form: [...new Set(new URLSearchParams(t).keys())].sort() }; } catch {}
  }
  if (/graphql/i.test(contentType)) return { graphql: true, bytes: t.length };
  return { kind: (contentType.split(";")[0] || "text").trim() || "text", bytes: t.length };
}

// GraphQL over POST: the operation name is what tells one call from another
// on a single /graphql URL, so it becomes part of the group.
function graphqlOperation(text) {
  try {
    const b = JSON.parse(text);
    const one = Array.isArray(b) ? b[0] : b;
    if (one && typeof one.query === "string") return one.operationName || (one.query.match(/^\s*(?:query|mutation|subscription)\s+(\w+)/) || [])[1] || "anonymous";
  } catch {}
  return null;
}

// ---- headers ------------------------------------------------------------------------

const PLAIN_HEADERS = new Set(["accept", "accept-encoding", "accept-language", "cache-control", "connection", "content-length", "content-type", "host", "origin", "pragma", "referer", "user-agent", "sec-ch-ua", "sec-ch-ua-mobile", "sec-ch-ua-platform", "sec-fetch-dest", "sec-fetch-mode", "sec-fetch-site", "priority", "upgrade", "sec-websocket-key", "sec-websocket-version", "sec-websocket-extensions"]);

// How a request proves who it is, by header name only: "bearer", "cookie",
// or the custom header that carries a key. Plus the app's own extra headers.
export function headerFacts(headers = {}) {
  const names = Object.keys(headers).map((h) => h.toLowerCase());
  const auth = [];
  const authz = Object.entries(headers).find(([k]) => k.toLowerCase() === "authorization")?.[1];
  if (authz != null) auth.push(/^bearer\s/i.test(String(authz)) ? "bearer" : /^basic\s/i.test(String(authz)) ? "basic" : "authorization");
  if (names.includes("cookie")) auth.push("cookie");
  for (const n of names) if (/token|api-?key|auth|session|csrf|xsrf/.test(n) && n !== "authorization") auth.push(`header:${n}`);
  const custom = names.filter((n) => !PLAIN_HEADERS.has(n) && !n.startsWith(":") && n !== "authorization" && n !== "cookie").sort();
  return { auth: [...new Set(auth)], headers: custom.slice(0, 20) };
}

// ---- who sent it ----------------------------------------------------------------------

// The first frames of the app's own code in a CDP initiator stack: which
// function, in which script, at which line. Frames without a URL (Morse's own
// kit, eval'd code) and the browser's internals are skipped.
export function initiatorOf(initiator) {
  const frames = [];
  for (let st = initiator?.stack; st && frames.length < 3; st = st.parent) {
    for (const f of st.callFrames || []) {
      if (!f.url || /^(chrome|devtools|extensions)::?\/\//.test(f.url) || /^morse:/.test(f.url)) continue;
      frames.push({ fn: f.functionName || "(anonymous)", script: shortUrl(f.url), line: (f.lineNumber ?? 0) + 1, column: (f.columnNumber ?? 0) + 1 });
      if (frames.length >= 3) break;
    }
  }
  if (frames.length) return frames;
  if (initiator?.url) return [{ fn: null, script: shortUrl(initiator.url), line: (initiator.lineNumber ?? 0) + 1 }];
  return [];
}
function shortUrl(u) {
  try { const x = new URL(u); return x.protocol.startsWith("http") ? x.pathname + (x.search ? "?…" : "") : `${x.protocol}//${x.host}${x.pathname}`; } catch { return String(u).slice(0, 200); }
}

// ---- the recorder ------------------------------------------------------------------------

// createRecorder(session) -> { start(), stop(), snapshot(opts), reset(), recording }
// session: a CDP page session ({ send, on }).
export function createRecorder(session, { now = () => Date.now() } = {}) {
  const groups = new Map();  // key -> group
  const live = new Map();    // requestId -> { key, type, mime, status, bytes }
  const sockets = new Map(); // requestId -> key
  const offs = [];
  let started = null, other = 0, recording = false;

  function groupFor(method, url, type, extra = "") {
    const p = urlPattern(url);
    if (!p) return null;
    const key = `${method} ${p.origin}${p.pattern}${extra ? " " + extra : ""}`;
    let g = groups.get(key);
    if (!g) {
      if (groups.size >= MAX_GROUPS) groups.delete(groups.keys().next().value);
      g = { method, origin: p.origin, pattern: p.pattern, ...(extra && { operation: extra }), types: new Set(), count: 0, statuses: new Map(), query: new Set(), auth: new Set(), headers: new Set(), request: undefined, response: undefined, messages: { sent: undefined, received: undefined }, initiators: [], firstSeen: now(), lastSeen: now(), failed: 0 };
      groups.set(key, g);
    }
    for (const q of p.query) g.query.add(q);
    g.types.add(type);
    g.count++;
    g.lastSeen = now();
    return { key, g };
  }

  function addInitiator(g, initiator) {
    const frames = initiatorOf(initiator);
    if (!frames.length) return;
    const sig = `${frames[0].script}:${frames[0].line}`;
    if (g.initiators.some((i) => `${i[0].script}:${i[0].line}` === sig)) return;
    if (g.initiators.length < MAX_INITIATORS) g.initiators.push(frames);
  }

  const handlers = {
    "Network.requestWillBeSent": ({ requestId, request, type, initiator }) => {
      if (!request || !API_TYPES.has(type || "Other")) { if (request) other++; return; }
      if (type === "Other" && !/^(POST|PUT|PATCH|DELETE)$/.test(request.method) && !/json/i.test(Object.entries(request.headers || {}).find(([k]) => k.toLowerCase() === "accept")?.[1] || "")) { other++; return; }
      const post = typeof request.postData === "string" ? request.postData : (request.postDataEntries || []).map((e) => { try { return Buffer.from(e.bytes || "", "base64").toString("utf8"); } catch { return ""; } }).join("") || null;
      const op = post && /graphql/i.test(request.url) ? graphqlOperation(post) : null;
      const hit = groupFor(request.method, request.url, type || "Other", op || "");
      if (!hit) return;
      const { g, key } = hit;
      const hf = headerFacts(request.headers);
      for (const a of hf.auth) g.auth.add(a);
      for (const h of hf.headers) g.headers.add(h);
      const ct = Object.entries(request.headers || {}).find(([k]) => k.toLowerCase() === "content-type")?.[1] || "";
      const shape = bodyShape(post, ct);
      if (shape) g.request = g.request && g.request.json && shape.json ? { json: mergeShape(g.request.json, shape.json) } : (g.request || shape);
      addInitiator(g, initiator);
      if (live.size >= MAX_LIVE) live.delete(live.keys().next().value);
      live.set(requestId, { key });
    },
    "Network.responseReceived": ({ requestId, response }) => {
      const r = live.get(requestId);
      if (!r || !response) return;
      const g = groups.get(r.key);
      if (g) g.statuses.set(response.status, (g.statuses.get(response.status) || 0) + 1);
      r.mime = response.mimeType || "";
    },
    "Network.loadingFinished": async ({ requestId, encodedDataLength }) => {
      const r = live.get(requestId);
      live.delete(requestId);
      if (!r) return;
      const g = groups.get(r.key);
      // One body per endpoint is read, and only JSON or text the app parses:
      // enough for the shape; the shape of later ones is merged in.
      if (!g || (g.response && g.responseSamples >= 3) || (encodedDataLength || 0) > MAX_BODY_BYTES) return;
      if (r.mime && !/json|text\/plain|javascript/i.test(r.mime)) { g.response ??= { kind: r.mime }; return; }
      try {
        const b = await session.send("Network.getResponseBody", { requestId });
        const text = b.base64Encoded ? Buffer.from(b.body, "base64").toString("utf8") : b.body;
        if (text.length > MAX_BODY_BYTES) return;
        const shape = bodyShape(text, r.mime);
        if (!shape) return;
        g.response = g.response?.json && shape.json ? { json: mergeShape(g.response.json, shape.json) } : (g.response?.json ? g.response : shape);
        g.responseSamples = (g.responseSamples || 0) + 1;
      } catch {}
    },
    "Network.loadingFailed": ({ requestId, canceled }) => {
      const r = live.get(requestId);
      live.delete(requestId);
      if (!r || canceled) return;
      const g = groups.get(r.key);
      if (g) g.failed++;
    },
    "Network.webSocketCreated": ({ requestId, url, initiator }) => {
      const hit = groupFor("WS", url, "WebSocket");
      if (!hit) return;
      addInitiator(hit.g, initiator);
      sockets.set(requestId, hit.key);
    },
    "Network.webSocketFrameSent": ({ requestId, response }) => frame(requestId, response, "sent"),
    "Network.webSocketFrameReceived": ({ requestId, response }) => frame(requestId, response, "received"),
    "Network.eventSourceMessageReceived": ({ requestId, data }) => {
      const r = live.get(requestId);
      const g = r && groups.get(r.key);
      if (!g) return;
      const shape = bodyShape(data);
      if (shape?.json) g.messages.received = mergeShape(g.messages.received, shape.json);
      else g.messages.received ??= shape;
    },
  };
  function frame(requestId, response, dir) {
    const g = groups.get(sockets.get(requestId));
    if (!g || !response || response.opcode !== 1) return; // text frames only
    g.frames = (g.frames || 0) + 1;
    const shape = bodyShape(response.payloadData);
    if (shape?.json) g.messages[dir] = mergeShape(g.messages[dir], shape.json);
    else g.messages[dir] ??= shape;
  }

  return {
    get recording() { return recording; },
    async start() {
      if (recording) return;
      for (const [ev, fn] of Object.entries(handlers)) offs.push(session.on(ev, fn));
      await session.send("Network.enable", { maxPostDataSize: 64 * 1024 });
      recording = true;
      started = now();
    },
    async stop() {
      if (!recording) return;
      recording = false;
      for (const off of offs.splice(0)) try { off(); } catch {}
      await session.send("Network.disable").catch(() => {});
    },
    reset() { groups.clear(); live.clear(); sockets.clear(); other = 0; started = now(); },
    // filter: a piece of text the endpoint's method, URL or initiator must contain.
    snapshot({ filter = null, limit = 60 } = {}) {
      const f = filter ? String(filter).toLowerCase() : null;
      const list = [...groups.values()]
        .filter((g) => !f || `${g.method} ${g.origin}${g.pattern} ${g.operation || ""} ${g.initiators.flat().map((i) => `${i.fn} ${i.script}`).join(" ")}`.toLowerCase().includes(f))
        .sort((a, b) => b.lastSeen - a.lastSeen)
        .slice(0, Math.max(1, Math.min(Number(limit) || 60, 200)))
        .map(view);
      return { recordingSince: started ? new Date(started).toISOString() : null, endpoints: list, total: groups.size, ignoredAssets: other };
    },
  };
}

function view(g) {
  const out = {
    method: g.method,
    url: `${g.origin}${g.pattern}`,
    ...(g.operation && { operation: g.operation }),
    via: [...g.types].join(", "),
    calls: g.count,
    status: Object.fromEntries(g.statuses),
    ...(g.failed && { failed: g.failed }),
    ...(g.query.size && { query: [...g.query] }),
    ...(g.auth.size && { auth: [...g.auth] }),
    ...(g.headers.size && { headers: [...g.headers] }),
    ...(g.request !== undefined && { request: g.request }),
    ...(g.response !== undefined && { response: g.response }),
    ...((g.messages.sent || g.messages.received) && { messages: g.messages, frames: g.frames || 0 }),
    sentBy: g.initiators,
  };
  return out;
}

// In the page: what it fetched before Morse started listening, from the
// browser's resource timing (URLs and how they were sent, nothing else).
export function pageEarlierRequests() {
  const kinds = new Set(["fetch", "xmlhttprequest", "beacon", "other"]);
  const out = [];
  for (const e of performance.getEntriesByType("resource")) {
    if (kinds.has(e.initiatorType)) out.push({ url: e.name, via: e.initiatorType });
    if (out.length >= 400) break;
  }
  return out;
}

// The earlier requests as patterns, counted: [{ url, via, calls }].
export function earlierPatterns(entries = []) {
  const m = new Map();
  for (const e of entries) {
    const p = urlPattern(e.url);
    if (!p) continue;
    const key = `${p.origin}${p.pattern}`;
    const x = m.get(key) || { url: key, via: e.via, calls: 0 };
    x.calls++;
    m.set(key, x);
  }
  return [...m.values()].sort((a, b) => b.calls - a.calls).slice(0, 80);
}
