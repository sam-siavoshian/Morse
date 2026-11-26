// src/rea — REA (Reverse Engineer Anything) integration. REA is a read-only
// code-analysis MCP server + CLI; Morse uses it to learn how an app works
// before an adapter changes it. REA never modifies a target.
//
//   ensureRea()                 locate REA + report version and providers
//   reaMcpConfig()              the MCP server entry handed to the agent
//   ReaClient                   MCP-over-stdio JSON-RPC client
//   buildDossier(target, opts)  the bounded quick pass → Dossier (cached)
//   loadDossier(target)         the cached Dossier for target+version, or null
//   openCode(file) / codeFor()  one binary's code: find functions by name,
//                               string or reference; read pseudocode or
//                               disassembly (REA's decompiler, or Morse's quick
//                               index for binaries too big for it)

export { ensureRea, reaMcpConfig, reaCommand, localReaScript, REA_PIN, REA_ENV_KEYS, analysisRows, DECOMPILER_SETUP, RIZIN_SETUP } from "./provision.js";
export { openCode, codeFor, closeAllCode, CodeView, DECOMPILE_MAX_BYTES } from "./code.js";
export { readImage, findStrings, findRefs, containingFunction } from "./quick.js";
export { ReaClient, parseToolResult } from "./client.js";
export { buildDossier, loadDossier, dossierFile, dossierDir } from "./dossier.js";
