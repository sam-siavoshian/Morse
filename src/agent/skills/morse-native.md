# Skill: changing a native app's running code

Read this before you hook, call or replace anything in a native program (ELF,
Mach-O, PE, Qt, GTK, .NET apphost — anything the `native` adapter attaches to).
It is the recipe that works, and the rules that keep the app alive. Most failed
native features failed the same way: a big injected script, never seen running,
that hooked the wrong code or crashed the app. Small and confirmed wins.

## 1. The recipe — in this order, one step at a time

1. **Find the code.** `native_find_function` by a **string** the behaviour shows
   or records (a label, a message, a log line), or by **name** when the binary
   keeps symbols (toolkit apps often export their signal handlers:
   `on_*_clicked`, `*_activate`, `*_changed`, `*_cb`). The program's own
   functions come first; `import:true` rows are library functions.
2. **Read it.** `native_function_code` (pseudocode). Look for two things: the
   function that runs when the behaviour happens, and an **accessor** the app
   already has for the value you need (a function that returns the current
   text, number, file name, item). Calling the app's own accessor is far more
   robust than reading raw struct offsets or stack slots.
3. **Target it.** An exported function: `{kind:"export", symbol}`. Otherwise
   `native_resolve` the static address and use the `target` it returns.
4. **Observe it, tiny.** `native_hook` with a one-line body, e.g.
   `onEnter: "emit({ hit: 1 })"`. Nothing else yet.
5. **Trigger it yourself.** Make the app run that code: find the control with
   `ui_tree` and press it with `ui_act` (a calculator key, a menu item, a view
   switch — anything that creates, sends and deletes none of the person's data;
   put back what it leaves on screen afterwards). If only a real action on their
   data would trigger it (saving a file, sending a message), ask the person to
   do it once with `ask_user`. Then `native_events`: your `emit` arrived and the
   hook's `hits` went up ⇒ right function. `hits: 0` ⇒ wrong function: go back
   to step 1 with another candidate instead of adding logic.
6. **Read the value.** In that hook, get what the feature needs (usually in
   `onLeave`, after the app did its work) through the app's accessor
   (`morse.call(...)`, below) and `emit` it. Trigger again and compare with what
   the app shows (`screenshot`, `ui_tree`). Fix until they match.
7. **Wire the backend and preview.** Add `morse.backend("<id>").post(...)` to
   that body, then `mod_preview` the native part **plus** the backend part. The
   result's `native.hooks` lists each hook; trigger the behaviour once more and
   read the row back with `backend_call`. Only now does the feature work.
   Remove your test rows.
8. **Then, if there is time, extras** — and confirm each one the same way.

Budget your steps: steps 1–3 should take a handful of calls. If ten reads have
not found the function, observe two or three candidates at once and let `hits`
decide.

## 2. Rules that keep the app alive

- Your bodies run **inside the app**. A JavaScript exception is caught and shown
  (`errors` / `lastError` on the hook in `native_events`); a wrong native call —
  wrong argument or return types, a bad pointer, a freed object — **kills the
  app**. Prefer reading through the app's accessors to raw memory.
- **Threads.** An `observe` or `replace` body runs on the thread that called the
  function; a UI handler's caller is the app's main thread, so toolkit calls are
  safe there. An `advanced` script's body, and anything in a `setTimeout` or
  after an `await`, runs on Morse's own thread: never call UI functions there —
  wrap them in `await morse.main(() => …)`.
- Never read stack slots (`this.context.rsp.add(n)`) or name a versioned library
  file (`libgtk-3.so.0.2409.32`): `morse.fn("gtk_button_get_label", …)` finds an
  export in whatever module has it.
- **UI goes inside the app's window, with the app's own widgets.**
  Don't build windows or widgets in a native app with raw toolkit calls in a
  hook: use a `view` action, which Morse builds on the app's main loop with its own toolkit, so
  it takes the app's theme, sits in its layout and moves with the window:
  1. `native_inspect what=widgets`: the app's window as its toolkit sees it
     (type, name, label, row or column). Pick the widget to sit next to.
  2. `{ kind:"native", action:{ kind:"view", anchor:{ type:"GtkButton", label:"Archive" }, place:"after",
     elements:[{ type:"entry", id:"n", placeholder:"How many" },
     { type:"button", id:"go", label:"Archive all", onClick:"return view.get('n').then(function (v) { return morse.backend('archive').post('/run', { n: v }); }).then(function (r) { return view.set('done', 'Done: ' + r.body.count); });" },
     { type:"label", id:"done", text:"" }] } }`
     Elements: button, label, entry, toggle, group (`direction` row|column).
     `place`: after or before the anchor, or start or end of a box anchor.
  3. Each `onClick`, `onChange` or `onSubmit` body runs in the app as
     `(morse, view, event)`: the kit below (the app's functions, the Morse
     Backend) plus `view.set(id, value)`, `view.get(id)` (a promise) and
     `view.show(id, on)`. `event.value` is an entry's text or a toggle's state.
     A setup body goes in `js`. Each use shows in `native_events`.
  Views build with GTK 3 (Linux, and GTK apps anywhere), AppKit (Mac) and
  Win32 controls (Windows). The anchor's `type` is what `what=widgets` shows:
  `GtkButton`, `NSButton` or `NSStackView`, `Button` or a window class. On
  Windows `name` is the control id (`id:102`). With no anchor, a view goes in
  a GTK window's first box, a Mac window's title bar, or the top right of a
  Windows window. Where `what=widgets` says there is no toolkit Morse can
  build in (Qt, WPF, WinUI, Electron, games draw their own controls),
  add a `ui` overlay part to the same `mod_preview` instead (Morse draws it
  over the window) and update it from your hook:
  `{ kind:"ui", overlay:{ anchor:"top-right", elements:[{ type:"text", id:"total", text:"Total: 0" }] } }`
  plus `morse.overlay.set("total", "Total: " + t)` in the native body.
- **On a Mac, if macOS won't let Morse in.** Most apps from a developer
  (Google Chrome among them) are signed so no program gets in as installed.
  The first native tool then reopens the app as a copy Morse signs itself
  (the person is asked, or autopilot says yes), and the copy can be got into:
  call the tool again once it has. Only an app macOS protects as part of the
  system (Messages, Safari, anything under /System) can't be got into at all;
  build that from outside (its window with `ui`, its scripting with `os`, a
  Morse page). Changing another app's window from a separate program (its
  opacity, its size) is refused by macOS too: change the window from inside
  the app: each of its `NSWindow`s gets `setAlphaValue:`, inside
  `morse.main(...)`.
- **If the app dies,** the tool result says so. Ask the person to reopen it
  (`ask_user`); Morse follows the new process by itself. Then take a smaller
  step. A change that crashed the app once will crash it again.

## 3. The kit inside every body (`morse`)

| | |
|---|---|
| `morse.fn(where, ret, args)` | a cached NativeFunction. `where`: an export name (`"g_free"`), `"module!symbol"`, a target object, or a pointer |
| `morse.call(where, ret, args, ...values)` | call it once, e.g. `morse.call("gtk_button_get_label", "pointer", ["pointer"], args[0])` |
| `morse.cstr(p)` | the UTF-8 string at `p`, or `null` (NULL or unreadable) |
| `morse.str(text)` | a C string the app can read, kept alive |
| `morse.main(fn)` | run `fn` on the app's main thread; resolves with its result |
| `morse.overlay.set(id, text)` | new text for the element with that `id` in this mod's `ui` overlay part (a button shows it as its label) |
| `morse.state` | an object kept for this part across calls; `morse.shared`: one object all parts share |
| `morse.backend(id)` | `.get/.post/.call` to your Morse Backend feature (morse-backend skill §8) |

In an observe hook `this` is one object per call, shared by its `onEnter` and
`onLeave`: set `this.x` on enter, read it on leave.

## 4. A complete example (an unnamed app; the shape, not its names)

```js
// 1-3: found by name and exported: target {kind:"export", symbol:"on_save_activate"};
//      its pseudocode shows on_save_activate(GtkMenuItem *item, AppWindow *win).
// 4-5: native_hook observe onEnter "emit({hit:1})", pressed File > Save with ui_act
//      (ask_user if saving is the person's call) → native_events shows hits: 1.
// 6-7: the part that goes in mod_preview with { kind:"backend", feature:"save-log" }:
{ kind: "native",
  target: { kind: "export", symbol: "on_save_activate" },
  action: { kind: "observe",
    onEnter: "this.win = args[1];",
    onLeave: `
      const doc = morse.call("app_window_get_document", "pointer", ["pointer"], this.win);
      const path = morse.cstr(morse.call("app_document_get_path", "pointer", ["pointer"], doc));
      emit({ saved: path });
      if (path) morse.backend("save-log").post("/saves", { path })
        .then(r => emit({ stored: r.ok }), e => emit({ error: String(e) }));
    ` } }
```
