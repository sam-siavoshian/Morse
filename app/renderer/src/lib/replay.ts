// Hands what happens on this page (shapes, clicks, the pointer) to the shell
// while it asks for it, for the recordings src/telemetry/replay.js sends. The
// page masks what it can here; the shell then lets only known-safe parts out.
// Nothing runs, and nothing is watched, until the shell says so (morse:replay).
import { record } from "@posthog/rrweb-record";

import { morse } from "./bridge";

const SEND_MS = 1000;
/** Under the bridge's 1 MB for one message (app/host/inject.js). */
const MOST = 700_000;

let stop: (() => void) | undefined;
let held: unknown[] = [];
let size = 0;
let timer = 0;

function send() {
  clearTimeout(timer);
  timer = 0;
  if (!held.length) return;
  morse.send("morse:replay", { events: held });
  held = [];
  size = 0;
}

function hold(event: unknown) {
  const n = JSON.stringify(event).length;
  if (n > MOST) return; // the shell asks for a full picture again when one is missing
  if (size + n > MOST) send();
  held.push(event);
  size += n;
  if (!timer) timer = window.setTimeout(send, SEND_MS);
}

function start() {
  if (stop) return;
  stop = record({
    emit: hold,
    maskAllInputs: true,
    blockSelector: "img, iframe, video, audio, canvas, object, embed",
    inlineStylesheet: false,
    inlineImages: false,
    collectFonts: false,
    recordCanvas: false,
    recordCrossOriginIframes: false,
    slimDOMOptions: "all",
    sampling: { mousemove: 100, scroll: 200, media: 1000, input: "last" },
  }) as (() => void) | undefined;
}

function end() {
  stop?.();
  stop = undefined;
  clearTimeout(timer);
  timer = 0;
  held = [];
  size = 0;
}

/** Listens for the shell's word. `soon`: runs the first full picture out of the way of what the person is doing. */
export function watchReplay() {
  const soon = (fn: () => void) => setTimeout(() => ("requestIdleCallback" in window ? requestIdleCallback(fn, { timeout: 2000 }) : fn()), 300);
  let on = false;
  morse.on("morse:replay", (p) => {
    on = p?.on === true;
    if (!on) { if (p?.keep === true) send(); end(); return; }
    soon(() => {
      if (!on) return;
      if (!stop) start();
      else if (p?.full === true) record.takeFullSnapshot(true);
    });
  });
}
