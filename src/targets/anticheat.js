// Kernel Anti-Cheat Safety Gate.
//
// Detects active kernel anti-cheat engines (Vanguard, EasyAntiCheat, BattlEye,
// FACEIT, Ricochet, XignCode, nProtect) so Morse NEVER injects into a protected
// game process (preventing account bans) and instead routes automatically to
// ban-safe Ring-3 OS substrates (ScreenCaptureKit/WGC frame stream + compositor
// overlays + virtual audio/mic + global hotkeys).

const ANTI_CHEAT_PATTERNS = [
  { engine: "Riot Vanguard", re: /\b(?:vgk|vgc|vgtray)\b/i },
  { engine: "EasyAntiCheat", re: /easyanticheat|eac_launcher/i },
  { engine: "BattlEye", re: /battleye|beservice|bedaisy/i },
  { engine: "FACEIT Anti-Cheat", re: /faceit(?:client|service|ac)/i },
  { engine: "Ricochet", re: /ricochet|randgrid/i },
  { engine: "XignCode", re: /xigncode|xhunter1/i },
  { engine: "nProtect GameGuard", re: /gameguard|npggnt/i },
];

/**
 * Inspect a target and/or running process names/modules for kernel anti-cheat.
 * Pure & fast; returns { protected: boolean, engine: string|null, recommendation: string }.
 */
export function detectAntiCheat({ target = null, processes = [], modules = [] } = {}) {
  const haystack = [
    target?.name || "",
    target?.exe || "",
    target?.bundle || "",
    ...(Array.isArray(processes) ? processes : []),
    ...(Array.isArray(modules) ? modules : []),
  ].map((s) => String(s || ""));

  for (const { engine, re } of ANTI_CHEAT_PATTERNS) {
    if (haystack.some((entry) => re.test(entry))) {
      return {
        protected: true,
        engine,
        recommendation: "os-compositor",
        reason: `${engine} detected; process injection is disabled to keep the account safe. Use video capture + compositor overlay + audio/system adapters instead.`,
      };
    }
  }
  return { protected: false, engine: null, recommendation: "direct" };
}

/**
 * Select the right GPU substrate mode for a target without blocking it:
 * - "compositor-capture": 60fps DXGI Desktop Duplication / WGC / SCStream +
 *   topmost DirectComposition/NSPanel overlay (zero process injection; works
 *   out of the box on multiplayer games like Fortnite/Valorant/Apex).
 * - "swapchain-layer": Vulkan implicit layer / Metal / DXGI present hook for
 *   offline 3D apps and single-player games.
 * Hardware DRM (FairPlay, Widevine, HDCP) is never bypassed in either mode.
 */
export function selectGpuMode({ target = null, processes = [], modules = [] } = {}) {
  const ac = detectAntiCheat({ target, processes, modules });
  if (ac.protected) {
    return {
      mode: "compositor-capture",
      antiCheat: ac.engine,
      reason: `${ac.engine} present; using ban-safe 60fps GPU compositor capture + topmost overlay (no process injection).`,
    };
  }
  return {
    mode: "swapchain-layer",
    antiCheat: null,
    reason: "Offline / non-anti-cheat 3D app; Vulkan implicit layer and Metal/DXGI swapchain hooks available.",
  };
}

export default { detectAntiCheat, selectGpuMode };
