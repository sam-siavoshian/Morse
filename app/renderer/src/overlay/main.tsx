import "../lib/boot";
import "../index.css";

import { TooltipProvider } from "@sam/design-system";
import { StrictMode, startTransition } from "react";
import { createRoot } from "react-dom/client";

import { morse } from "../lib/bridge";
import { watchReplay } from "../lib/replay";
import { Overlay, Warmup } from "./Overlay";

watchReplay();

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <TooltipProvider>
      <Overlay />
    </TooltipProvider>
  </StrictMode>,
);

// Draw the bar once, hidden, while the overlay waits, then drop it: the first
// shortcut press after Morse starts is then as quick as the rest (39 -> 7 ms to
// draw and lay out the bar; later ones take 5 ms).
// It has to be in the page, so styles, layout and fonts are warmed too. If the
// bar opens for real first, the warm-up is dropped (or never started), so the
// shortcut never waits behind it.
let opened = false;
let drop = () => {};
morse.on("morse:open", () => { opened = true; drop(); });
const warm = () => {
  if (opened) return;
  const el = document.createElement("div");
  el.setAttribute("aria-hidden", "true"); el.inert = true;
  el.className = "invisible pointer-events-none fixed inset-x-0 bottom-0";
  document.body.appendChild(el);
  const root = createRoot(el);
  drop = () => { drop = () => {}; root.unmount(); el.remove(); };
  // Dropped two frames after it is on the page: styled, laid out and painted once.
  const done = () => requestAnimationFrame(() => requestAnimationFrame(() => drop()));
  startTransition(() => root.render(<TooltipProvider><Warmup onDrawn={done} /></TooltipProvider>));
};
// It starts a second after the page has loaded, at an idle moment: a shortcut
// pressed as the overlay loads is drawn on its own.
const idle = () => ("requestIdleCallback" in window ? requestIdleCallback(warm, { timeout: 1000 }) : warm());
const later = () => setTimeout(idle, 1000);
if (document.readyState === "complete") later(); else addEventListener("load", later, { once: true });
