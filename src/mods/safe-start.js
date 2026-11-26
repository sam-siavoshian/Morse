// Safe start: a mod that crashed its target twice is disabled.
//
// Saved mods re-apply automatically when their app starts (the service watches
// processes). If applying a mod takes the target down, re-applying it on every
// launch would trap the app in a crash loop. So each mod carries a little run
// state (`_state`), and after two crashes attributed to it, it's held back
// ("disabled by safe start") until the person turns it back on, which clears the
// count.
//
// A "crash" here means: the mod was applied, and the target died within a short
// window afterward, with no clean detach in between. The service decides when
// that happened and calls recordCrash/recordClean; this module is the pure
// state machine.

export const CRASH_LIMIT = 2;

export function initialState() { return { crashes: 0, lastCrashAt: null, disabledBySafeStart: false, appliedAt: null }; }

export function getState(mod) { return (mod && mod._state) || initialState(); }

// A mod is safe to auto-apply when it's active and not disabled by safe start.
export function isSafeToApply(mod) {
  if (!mod || mod.active === false) return false;
  const s = getState(mod);
  return !s.disabledBySafeStart;
}

// Record that we applied the mod (starts the crash window).
export function recordApplied(mod, now = Date.now()) {
  return withState(mod, s => ({ ...s, appliedAt: now }));
}

// Record a clean run (the target ran fine, or we detached cleanly): reset the
// crash count so an old, since-fixed crash doesn't haunt the mod forever.
export function recordClean(mod) {
  return withState(mod, () => initialState());
}

// Record a crash attributed to this mod. Two ⇒ disabled by safe start.
export function recordCrash(mod, now = Date.now()) {
  return withState(mod, s => {
    const crashes = (s.crashes || 0) + 1;
    return { ...s, crashes, lastCrashAt: now, disabledBySafeStart: crashes >= CRASH_LIMIT };
  });
}

// Turning the mod back on (the person's choice) clears safe start.
export function clearSafeStart(mod) {
  return withState(mod, s => ({ ...s, crashes: 0, disabledBySafeStart: false }));
}

function withState(mod, fn) {
  const next = { ...mod, _state: fn(getState(mod)) };
  return next;
}

// Local-only state never travels with an exported mod: safe-start counts, and
// the person's consent to reopen the app (reopen), which was given on this computer.
export function stripState(mod) {
  const { _state, reopen, ...rest } = mod || {};
  return rest;
}
