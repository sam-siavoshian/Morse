// Code a change added, run in a sandboxed frame (frame.html, app/renderer/frame):
// a page a change to Morse added to the Morse window, and an interactive overlay
// part. The frame is its own opaque origin with no network (the host's
// FRAME_CSP): it can't reach this page, its window.morse or the shell. Its only
// way out is a message to this page, which hands each call to `onRequest`
// (the page's own bridge: parts:bridge or self:bridge), where the shell and
// the service decide what is allowed.
//
// One page per frame: give the component a new `key` to load another.

import { useEffect, useRef } from "react";

export interface FramePage { html?: string; css?: string; js?: string; interactive?: boolean }

/** The kit's variables as this page has them, for the frame's :root (light or dark alike). */
export function readDesignTokens(): string {
  try {
    const cs = getComputedStyle(document.documentElement);
    const names = ["--background", "--foreground", "--card", "--card-foreground", "--muted", "--muted-foreground", "--border", "--primary", "--primary-foreground", "--accent", "--accent-foreground", "--radius", "--font-sans"];
    const tokens = names.map((k) => { const v = cs.getPropertyValue(k).trim(); return v ? `${k}: ${v};` : ""; }).filter(Boolean);
    // The frame takes this page's light or dark. Chromium (WebView2's engine)
    // paints an opaque white ground under a frame whose color scheme differs
    // from the page's, under the dark theme's light text.
    if (cs.colorScheme && /^[a-z ]+$/.test(cs.colorScheme)) tokens.push(`color-scheme: ${cs.colorScheme};`);
    return tokens.join(" ").replace(/[{}<]/g, "");
  } catch {
    return "";
  }
}

/** A short fingerprint of a page's content: give it to `key`, so a changed page gets a new frame. */
export function pageKey(page: FramePage): string {
  let h = 0x811c9dc5;
  const text = `${page.html || ""}\u0000${page.css || ""}\u0000${page.js || ""}\u0000${page.interactive ? 1 : 0}`;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  return (h >>> 0).toString(16);
}

export function SandboxFrame({ page, title, className, onRequest, onFocus, onError }: {
  page: FramePage;
  title: string;
  className?: string;
  onRequest: (req: unknown) => Promise<unknown>;
  onFocus?: (on: boolean) => void;
  onError?: (message: string) => void;
}) {
  const frame = useRef<HTMLIFrameElement>(null);
  // The latest props, for a listener set up once.
  const latest = useRef({ page, onRequest, onFocus, onError });
  latest.current = { page, onRequest, onFocus, onError };

  useEffect(() => {
    const onMessage = async (ev: MessageEvent) => {
      const win = frame.current?.contentWindow;
      if (!win || ev.source !== win) return;
      const d = ev.data;
      if (!d || typeof d !== "object") return;
      const { page: p, onRequest: ask, onFocus: focus, onError: fail } = latest.current;
      if (d.type === "morse:frame-ready") {
        win.postMessage({ type: "morse:frame-load", html: p.html || "", css: p.css || "", js: p.js || "", interactive: !!p.interactive, tokens: readDesignTokens() }, "*");
      } else if (d.type === "morse:focus") {
        focus?.(!!d.on);
      } else if (d.type === "morse:frame-error") {
        fail?.(String(d.message || "").slice(0, 500));
      } else if (d.type === "morse:bridge-req" && typeof d.rid === "string") {
        try {
          const result = await ask(d.req && typeof d.req === "object" ? d.req : {});
          frame.current?.contentWindow?.postMessage({ type: "morse:bridge-res", rid: d.rid, result }, "*");
        } catch (err) {
          const error = err instanceof Error ? err.message : String(err);
          frame.current?.contentWindow?.postMessage({ type: "morse:bridge-res", rid: d.rid, error }, "*");
        }
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, []);

  return <iframe ref={frame} title={title} sandbox="allow-scripts" src="/frame.html" className={className} />;
}
