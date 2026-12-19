// The renderer's only way to the shell: the `window.morse` bridge that
// app/preload.cjs exposes (contextIsolation and the sandbox are on). These are
// the channels it allows (the list and each payload are in preload.cjs's header).

export type FromMain =
  | "morse:open" | "morse:session" | "session.event" | "morse:mods" | "morse:credits" | "morse:show-mods" | "morse:hide" | "morse:parts"
  | "morse:render" | "morse:state" | "tray:state" | "settings:state" | "parts:result" | "settings:page" | "account:state" | "update:state" | "keys:changed"
  | "morse:accessibility" | "perms:state";
export type ToMain =
  | "morse:submit" | "morse:cancel" | "morse:answer" | "morse:keep" | "morse:undo"
  | "morse:close" | "morse:settings" | "morse:interactive" | "morse:mod" | "morse:ready" | "morse:size" | "morse:drag"
  | "tray:action" | "settings:set" | "settings:ready" | "parts:click" | "parts:ready" | "parts:shape" | "parts:drag" | "parts:set" | "parts:focus" | "parts:bridge" | "account:action"
  | "update:restart" | "update:check" | "keys:list" | "keys:set" | "keys:remove" | "morse:apps" | "morse:switch"
  | "morse:accessibility" | "perms:allow" | "morse:pick";

export interface MorseBridge {
  platform: string;
  on(channel: FromMain, fn: (payload: any) => void): () => void;
  send(channel: ToMain, payload?: unknown): void;
  invoke(channel: ToMain, payload?: unknown): Promise<any>;
}

declare global {
  interface Window { morse?: MorseBridge }
}

/** Outside the shell (a plain browser) the page still draws, and nothing is sent. */
const absent: MorseBridge = {
  platform: "linux",
  on: () => () => {},
  send: () => {},
  invoke: () => Promise.reject(new Error("Morse isn't running")),
};

export const morse: MorseBridge = window.morse ?? absent;
