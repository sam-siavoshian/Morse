// The renderer's only way to the shell: the `window.morse` bridge that
// app/host/inject.js gives each Morse page (the host checks the same lists,
// app/host/src/allow.rs). These are the channels it allows.

export type FromMain =
  | "morse:open" | "morse:session" | "session.event" | "morse:mods" | "morse:credits" | "morse:show-mods" | "morse:shown" | "morse:hide" | "morse:parts"
  | "morse:render" | "morse:state" | "settings:state" | "parts:result" | "settings:page" | "account:state" | "update:state" | "keys:changed"
  | "morse:accessibility" | "perms:state"
  | "morse:self" | "morse:run" | "parts:pulse" | "morse:mini" | "morse:replay";
export type ToMain =
  | "morse:submit" | "morse:cancel" | "morse:answer" | "morse:keep" | "morse:undo"
  | "morse:close" | "morse:settings" | "morse:interactive" | "morse:mod" | "morse:ready" | "morse:size" | "morse:drag"
  | "features:action" | "settings:set" | "settings:ready" | "parts:click" | "parts:ready" | "parts:shape" | "parts:drag" | "parts:set" | "parts:focus" | "parts:bridge" | "account:action"
  | "update:restart" | "update:check" | "keys:list" | "keys:set" | "keys:remove" | "morse:apps" | "morse:switch"
  | "morse:accessibility" | "perms:allow" | "morse:show" | "self:bridge" | "morse:minimize" | "morse:end" | "morse:ideas" | "morse:replay" | "morse:page" | "recordings:seen";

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
