// macOS's Accessibility permission: Morse needs it to use other apps' buttons
// and menus. macOS lists an app under System Settings › Privacy & Security ›
// Accessibility only once that app asked, and only the person can turn it on
// there. So "Allow" asks (Morse shows up in the list, and the list opens),
// then this checks every second until it's on, for up to WAIT_FOR_MS. Nobody
// has to find the setting, and Morse carries on by itself once it's on.
//
//   const ax = createAccessibility({ check, onChange })
//     check(ask) -> Promise<boolean>   the host's answer (electron.js
//                                      systemPreferences.isTrustedAccessibilityClient)
//     onChange(state)                  when the state changes
//   ax.state       "on" | "off" | "waiting" | null (not asked yet)
//   ax.refresh()   -> state: asks again (while waiting, the wait answers instead)
//   ax.allow()     -> Promise<boolean>: true once it's on; false when stopped
//                  or the wait ran out. A call while waiting opens the list
//                  again (the person closed it; at most once every
//                  REASK_MS, so a double click opens it once) and joins the wait.
//   ax.stop()      stops waiting (the person said Not now, or closed Morse)

export const WAIT_EVERY_MS = 1000;
export const WAIT_FOR_MS = 10 * 60 * 1000;
export const REASK_MS = 2000;

const pause = (ms) => new Promise((r) => setTimeout(r, ms));

export function createAccessibility({ check, onChange = () => {}, every = WAIT_EVERY_MS, waitFor = WAIT_FOR_MS, reask = REASK_MS, now = Date.now, sleep = pause } = {}) {
  let state = null;
  let askedAt = -Infinity; // when macOS was last asked to show the list
  let waiting = null; // the running allow()
  let run = 0;        // which allow() is the live one: stop() moves it on
  const set = (next) => { if (next !== state) { state = next; onChange(next); } };
  // A host that couldn't answer counts as "not on": nothing is assumed allowed.
  const ask = (prompt) => Promise.resolve().then(() => check(prompt)).then((on) => on === true, () => false);

  async function refresh() {
    if (waiting) return state;
    const on = await ask(false);
    if (!waiting) set(on ? "on" : "off");
    return state;
  }

  // Ask macOS to list Morse and open the list.
  const show = () => { askedAt = now(); return ask(true); };

  function allow() {
    if (waiting) { if (now() - askedAt >= reask) show(); return waiting; }
    const mine = ++run;
    set("waiting");
    const p = (async () => {
      let on = await show();
      const end = now() + waitFor;
      while (!on && mine === run && now() < end) {
        await sleep(every);
        if (mine !== run) break;
        on = await ask(false);
      }
      if (mine !== run) return false;
      waiting = null;
      set(on ? "on" : "off");
      return on;
    })();
    waiting = p;
    return p;
  }

  function stop() {
    if (!waiting) return;
    run++;
    waiting = null;
    set("off");
  }

  return { get state() { return state; }, refresh, allow, stop };
}
