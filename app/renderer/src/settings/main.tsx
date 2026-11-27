import "../lib/boot";
import "../index.css";

import { TooltipProvider } from "@sam/design-system";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { MorseWindow } from "./MorseWindow";

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <TooltipProvider>
      <MorseWindow />
    </TooltipProvider>
  </StrictMode>,
);
