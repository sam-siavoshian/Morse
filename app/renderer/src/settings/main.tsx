import "../lib/boot";
import "../index.css";

import { TooltipProvider } from "@sam/design-system";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { watchReplay } from "../lib/replay";
import { MorseWindow } from "./MorseWindow";

watchReplay();

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <TooltipProvider>
      <MorseWindow />
    </TooltipProvider>
  </StrictMode>,
);
