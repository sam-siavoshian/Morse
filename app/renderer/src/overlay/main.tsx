import "../lib/boot";
import "../index.css";

import { TooltipProvider } from "@sam/design-system";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { Overlay, Warmup } from "./Overlay";

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <TooltipProvider>
      <Overlay />
    </TooltipProvider>
  </StrictMode>,
);

// Draw the bar once, hidden, while the overlay waits, then drop it: the first
// shortcut press after Morse starts is then as quick as the rest (47 -> 15 ms).
// It has to be in the page, so styles, layout and fonts are warmed too.
const warm = () => {
  const el = document.createElement("div");
  el.setAttribute("aria-hidden", "true"); el.inert = true;
  el.className = "invisible pointer-events-none fixed inset-x-0 bottom-0";
  document.body.appendChild(el);
  const root = createRoot(el);
  root.render(<TooltipProvider><Warmup /></TooltipProvider>);
  requestAnimationFrame(() => requestAnimationFrame(() => { root.unmount(); el.remove(); }));
};
if ("requestIdleCallback" in window) requestIdleCallback(warm, { timeout: 2000 }); else setTimeout(warm, 200);
