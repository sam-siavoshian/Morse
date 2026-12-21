// The bar steps aside while Morse types or clicks in the app under it
// (src/service/aside.js asks), and stays on screen meanwhile. For keys it gives
// up the keyboard, and takes it back a moment after the last of them, so an
// app's own menu isn't closed between one key and the next. For a click, clicks
// pass through it, only until that click is done: the person may want Stop.
// macOS only: elsewhere typing in an app brings its window to the front, which
// takes the keyboard off the bar.

/**
 * bar(): the overlay window, or null. frontmost(): the app in front, { pid }.
 * backMs: how long after the last keys. maxMs: the longest one action may take.
 */
export function createBarAside({ bar, frontmost, setClickThrough, platform = process.platform, backMs = 1500, maxMs = 90000, log = () => {} }) {
  let keys = null; // { win, focused, pid } while the bar is without the keyboard
  let wanted = false; // the page wants the pointer (it is over the card)
  let timer = null;
  const typing = new Set(), clicking = new Map(); // id -> its limit
  const front = async () => { try { return (await frontmost())?.pid ?? null; } catch (e) { log("aside", e?.message || e); return null; } };
  const later = (ms) => { clearTimeout(timer); timer = setTimeout(back, ms); timer.unref?.(); };
  const pointer = () => { const w = bar(); if (w && !w.isDestroyed()) setClickThrough(w, clicking.size > 0 || !wanted); };

  // The bar can have the keyboard again.
  function over() {
    clearTimeout(timer); timer = null; typing.clear();
    const was = keys; keys = null;
    if (was && !was.win.isDestroyed()) was.win.setFocusable(true);
    return was;
  }
  // The person opened, closed or resized the bar, and the caller gives it the
  // keyboard. While keys are still going to the app that has to wait for them.
  function release() {
    const had = !!keys?.focused;
    if (keys && typing.size) keys.asked = true;
    else over();
    return had;
  }
  // The keyboard back to the bar, unless the person went to another app or put the bar away.
  async function back() {
    const was = over();
    if (!was || was.win.isDestroyed() || !was.win.isVisible()) return;
    if (was.asked) return was.win.focus();
    if (!was.focused) return;
    const pid = await front();
    if (!keys && pid === was.pid && !was.win.isDestroyed() && was.win.isVisible()) was.win.focus();
  }
  function clicked(id) {
    if (!clicking.has(id)) return;
    clearTimeout(clicking.get(id)); clicking.delete(id);
    pointer();
  }

  return {
    /** An action begins ("keys" or "click"). Resolves once the bar is out of its way. */
    async start(id, what) {
      const win = bar();
      if (platform !== "darwin" || !win || win.isDestroyed()) return;
      if (what === "click") {
        const limit = setTimeout(() => clicked(id), maxMs); limit.unref?.();
        clicking.set(id, limit);
        pointer();
      } else {
        typing.add(id);
        later(maxMs);
        if (!keys) {
          const mine = keys = { win, focused: win.isVisible() && win.isFocused(), pid: null };
          win.setFocusable(false);
          mine.pid = await front();
        }
      }
      await win.syncState(); // answered after the calls above were
    },
    /** An action ended. */
    end(id) {
      clicked(id);
      if (typing.delete(id) && !typing.size && keys) keys.asked ? back() : later(backMs);
    },
    /** The page wants the pointer, or clicks can pass through the bar. */
    interactive(on) { wanted = !!on; pointer(); },
    /** The person opened, closed or resized the bar. True when it had the keyboard before it stepped aside. */
    release,
    /** The service is gone, and what it was typing with it. */
    reset() { over(); for (const id of [...clicking.keys()]) clicked(id); },
  };
}
