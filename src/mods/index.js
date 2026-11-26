// src/mods — mod format v2: schema, store, apply/revert, safe start, migration,
// export/import, and matching mods to a TargetContext. The public surface.
//
// A mod is data (ARCHITECTURE.md): what the user asked for, which app it belongs
// to, and the parts that implement it (web/native/ui/backend). This module owns
// the mod's whole lifecycle except the adapters themselves (src/adapters) and
// the Morse Backend (src/backend); it drives them through the one adapter
// interface and the small backend interface in backend.js. The service
// (src/service/compose.js) wires these into its store / apply / safe-start flow.

export { MOD_VERSION, PART_KINDS, PROGRAM_ACTIONS, ID_PATTERN, createMod, newId, validateMod, validatePart, adapterForPart, normalizeMatch } from "./schema.js";
export { createStore } from "./store.js";
export { modMatches, modsForTarget, matchFor } from "./match.js";
export { applyMod, revertMod, revertTransaction } from "./apply.js";
export { assertBackend, applyBackendPart, fakeBackend } from "./backend.js";
export { CRASH_LIMIT, initialState, getState, isSafeToApply, recordApplied, recordClean, recordCrash, clearSafeStart, stripState } from "./safe-start.js";
export { isV1, migrateMod, migrateAll } from "./migrate.js";
export { exportMod, importMod, exportFilename, ENVELOPE, EXPORT_EXT } from "./io.js";
