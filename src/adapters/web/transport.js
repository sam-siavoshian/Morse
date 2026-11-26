// A minimal Chrome DevTools Protocol client for the web adapter.
//
// The debugging transport is an implementation detail internal to the web
// adapter: nothing outside src/adapters/web/ knows the mechanism. This module
// speaks CDP over a WebSocket to a debugging endpoint (the flat-session model:
// one connection, Target.attachToTarget with flatten:true, a sessionId per
// target).

// What a session shares: numbered requests/answers, events by name, a "close".
class Session {
  constructor() { this.seq = 0; this.pending = new Map(); this.handlers = new Map(); this.closed = false; }
  send(method, params = {}, { timeoutMs = 10000 } = {}) {
    if (this.closed) return Promise.reject(new Error("CDP session closed"));
    const id = this.nextId();
    return new Promise((resolve, reject) => {
      const entry = { resolve, reject, method };
      if (timeoutMs > 0) entry.timer = setTimeout(() => {
        if (this.pending.get(id) !== entry) return;
        this.pending.delete(id);
        reject(Object.assign(new Error(`${method} timed out`), { timeout: true }));
      }, timeoutMs);
      this.pending.set(id, entry);
      try { this.write({ id, method, params }); }
      catch (e) { clearTimeout(entry.timer); this.pending.delete(id); reject(e); }
    });
  }
  nextId() { return ++this.seq; }
  on(event, fn) { (this.handlers.get(event) || this.handlers.set(event, []).get(event)).push(fn); return () => this.off(event, fn); }
  off(event, fn) { const l = this.handlers.get(event); if (l) this.handlers.set(event, l.filter(f => f !== fn)); }
  emit(event, params) { for (const fn of this.handlers.get(event) || []) { try { fn(params); } catch {} } }
  dispatch(msg) {
    if (msg.id != null) {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      msg.error ? p.reject(new Error(`${p.method}: ${msg.error.message}`)) : p.resolve(msg.result);
    } else if (msg.method) this.emit(msg.method, msg.params);
  }
  ended() {
    if (this.over) return;
    this.over = this.closed = true;
    for (const { reject, timer } of this.pending.values()) { clearTimeout(timer); reject(new Error("CDP session closed")); }
    this.pending.clear();
    this.emit("close");
  }
}

// The browser-level connection (one WebSocket to /json/version's
// webSocketDebuggerUrl), carrying every target's flat session.
export class BrowserConnection {
  constructor(ws) {
    this.ws = ws;
    this.seq = 0;
    this.sessions = new Map(); // sessionId -> TargetSession
    this.root = new (class extends Session {
      constructor(c) { super(); this.c = c; }
      nextId() { return this.c.nextId(); }
      write(m) { this.c.write(m); }
    })(this);
    ws.addEventListener("message", e => { let m; try { m = JSON.parse(e.data); } catch { return; } this.dispatch(m); });
    ws.addEventListener("close", () => this.ended());
    this.root.on("Target.detachedFromTarget", ({ sessionId }) => {
      const s = this.sessions.get(sessionId);
      if (s) { this.sessions.delete(sessionId); s.ended(); }
    });
  }
  static connect(wsUrl, { timeoutMs = 10000 } = {}) {
    return new Promise((resolve, reject) => {
      let settled = false, ws;
      const finish = (fn, v) => { if (settled) return; settled = true; clearTimeout(timer); fn(v); };
      const timer = setTimeout(() => { try { ws?.close(); } catch {} finish(reject, new Error(`Could not connect to ${wsUrl}`)); }, timeoutMs);
      try { ws = new WebSocket(wsUrl); } catch (e) { finish(reject, e); return; }
      const c = new BrowserConnection(ws);
      ws.addEventListener("open", () => finish(resolve, c), { once: true });
      ws.addEventListener("error", () => finish(reject, new Error(`Could not connect to ${wsUrl}`)), { once: true });
    });
  }
  nextId() { return ++this.seq; }
  write(msg) { if (this.closed) throw new Error("CDP connection closed"); this.ws.send(JSON.stringify(msg)); }
  dispatch(msg) { if (msg.sessionId) this.sessions.get(msg.sessionId)?.dispatch(msg); else this.root.dispatch(msg); }
  async listTargets() {
    const r = await this.root.send("Target.getTargets", {}, { timeoutMs: 4000 });
    return (r.targetInfos || []).map(targetInfo);
  }
  async attachToTarget(targetId) {
    const { sessionId } = await this.root.send("Target.attachToTarget", { targetId, flatten: true }, { timeoutMs: 4000 });
    return this.adopt(sessionId);
  }
  // The session object for a sessionId the browser attached on its own
  // (Target.attachedToTarget under Target.setAutoAttach).
  adopt(sessionId) {
    let s = this.sessions.get(sessionId);
    if (!s) this.sessions.set(sessionId, s = new TargetSession(this, sessionId));
    return s;
  }
  on(event, fn) { return this.root.on(event, fn); }
  ended() {
    if (this.closed) return;
    this.closed = true;
    for (const s of [...this.sessions.values()]) s.ended();
    this.sessions.clear();
    this.root.ended();
  }
  close() { try { this.ws.close(); } catch {} this.ended(); }
}

// A Target.TargetInfo as the adapter describes a target.
export function targetInfo(t) {
  return { id: t.targetId, type: t.type, title: t.title, url: t.url, attached: t.attached, openerId: t.openerId || null, browserContextId: t.browserContextId || null };
}

// One target over its flat session.
class TargetSession extends Session {
  constructor(conn, sessionId) { super(); this.conn = conn; this.sessionId = sessionId; }
  nextId() { return this.conn.nextId(); }
  write(msg) { this.conn.write({ ...msg, sessionId: this.sessionId }); }
  detachTarget() {
    if (!this.conn.closed) this.conn.root.send("Target.detachFromTarget", { sessionId: this.sessionId }).catch(() => {});
    this.conn.sessions.delete(this.sessionId);
    this.ended();
  }
}

// GET /json/version on a loopback DevTools port.
export async function httpVersion(port, ms = 1500) {
  const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(ms) });
  return res.json();
}
