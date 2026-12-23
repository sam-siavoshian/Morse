// Morse, for native-view-unload-live.test.js: puts a button in the app with
// this pid, then waits to be killed. The second argument is what a press does,
// the third where the button goes: "toolbar" or "title bar".
// "late" on stdin sends the app answers that nobody waits for any more;
// "another" puts a second view in, and doesn't wait for it; "again" leaves the
// app and comes back at once; "undo" and "leave" say how long it took.
import { createInterface } from "node:readline";
import * as native from "../../../src/adapters/native/index.js";

const pid = Number(process.argv[2]), does = process.argv[3], at = process.argv[4] === "title bar" ? {} : { anchor: { name: "toolbar" }, place: "end" };
const target = { id: "press", name: "Press", pid, platform: "macos", kind: "native", owner: { isCurrentUser: true } };
const button = { kind: "native", id: "v", action: { kind: "view", ...at, js: "globalThis.__view = view;", elements: [
  { type: "button", id: "press", label: "Press", onClick: `${does} return view.set("said", "pressed");` },
  { type: "label", id: "said", text: "" }] } };
let session;
try { session = await native.attach(target, {}); } catch (e) { console.log("SKIP " + e.message); process.exit(0); }
const put = await session.apply(button);
console.log("APPLIED");
for await (const line of createInterface({ input: process.stdin })) if (line === "another") {
  session.apply({ kind: "native", id: "w", action: { kind: "view", anchor: { name: "toolbar" }, place: "end", elements: [{ type: "button", id: "press", label: "Press" }] } }).catch(() => {});
} else if (line === "again") {
  await session.detach();
  session = await native.attach(target, {});
  await session.apply(button);
  console.log("AGAIN");
} else if (line === "undo" || line === "leave") {
  const at = performance.now();
  if (line === "undo") await session.revert(put);
  await session.detach();
  console.log(`LEFT after ${Math.round(performance.now() - at)} ms`);
} else if (line === "late") {
  // Then the script's memory is tidied, again and again, as it is in time by itself.
  await session.apply({ kind: "native", id: "late", action: { kind: "advanced", script: `
    for (var i = 0; i < 50; i++) globalThis.__view.set("said", "x" + i).catch(function () {});
    var t = setInterval(function () { gc(); for (var i = 0; i < 200; i++) new NativeCallback(function () {}, "void", []); }, 300);
    return function () { clearInterval(t); };` } });
  console.log("SENT");
}
