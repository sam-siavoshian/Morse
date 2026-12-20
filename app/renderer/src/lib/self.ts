// What the person's changes to Morse itself add to this page (src/adapters/self):
// CSS, buttons in the bar, pages and items in the Morse window. The shell sends this
// page's share on morse:self when the page is ready and whenever it changes.
//
// The CSS goes in one <style> at the end of <head>. It is taken off while a
// protected screen shows (the OK and sign-in screens in the bar, the Keys,
// Account and Settings pages in the Morse window): a change to Morse can
// restyle Morse, but never the screens where the person says yes, signs in or
// types a key, nor the page with the switch that turns the changes off.

import { useEffect, useLayoutEffect, useState } from "react";

import { morse } from "./bridge";

export interface SelfCommand { id: string; label: string; request: string }
export interface SelfPanel { id: string; title: string; html: string; css: string; js: string; tooBig?: boolean }
/** An item in the Morse window: it opens a page (panel), or asks Morse for something over an app (the shell holds the request). */
export interface SelfItem { id: string; label: string; panel?: string }
export interface SelfView { on: boolean; css: string; commands: SelfCommand[]; panels: SelfPanel[]; items: SelfItem[] }

export const NO_SELF: SelfView = Object.freeze({ on: true, css: "", commands: [], panels: [], items: [] }) as SelfView;

const str = (v: unknown, max: number) => (typeof v === "string" ? v.slice(0, max) : "");

/** The shell's message, checked: strings and lists only. */
export function readSelf(p: unknown): SelfView {
  if (!p || typeof p !== "object") return NO_SELF;
  const o = p as Record<string, unknown>;
  const rows = (v: unknown, n: number) => (Array.isArray(v) ? v.slice(0, n).filter((x) => x && typeof x === "object" && typeof (x as { id?: unknown }).id === "string") : []) as Record<string, unknown>[];
  return {
    on: o.on !== false,
    css: str(o.css, 1 << 19),
    commands: rows(o.commands, 8).map((c) => ({ id: str(c.id, 200), label: str(c.label, 40), request: str(c.request, 2000) })).filter((c) => c.label && c.request),
    panels: rows(o.panels, 24).map((x) => ({ id: str(x.id, 200), title: str(x.title, 60) || "Untitled", html: str(x.html, 128 * 1024), css: str(x.css, 64 * 1024), js: str(x.js, 256 * 1024), ...(x.tooBig === true && { tooBig: true }) })),
    items: rows(o.items, 12).map((x) => ({ id: str(x.id, 200), label: str(x.label, 40), ...(typeof x.panel === "string" && x.panel && { panel: str(x.panel, 200) }) })).filter((x) => x.label),
  };
}

/** This page's share of the changes to Morse, kept up to date. */
export function useSelf(): SelfView {
  const [view, setView] = useState<SelfView>(NO_SELF);
  useEffect(() => morse.on("morse:self", (p) => setView(readSelf(p))), []);
  return view;
}

/** The screens a change to Morse never restyles. */
export const PROTECTED = Object.freeze({ overlay: ["permission", "signin"], window: ["keys", "account", "settings"] });

/** The CSS this page should carry right now: none while it is off, or on a protected screen. */
export function selfCss(view: SelfView, screen: string, page: keyof typeof PROTECTED): string {
  if (!view.on || !view.css) return "";
  return (PROTECTED[page] as readonly string[]).includes(screen) ? "" : view.css;
}

/** Put `css` in the page (one <style>, last in <head>), or take it out when empty. */
export function useSelfStyle(css: string) {
  // Before paint, so a protected screen never shows a frame with the CSS on.
  useLayoutEffect(() => {
    if (!css) return;
    const el = document.createElement("style");
    el.dataset.morseSelf = "";
    el.textContent = css;
    document.head.appendChild(el);
    return () => el.remove();
  }, [css]);
}
