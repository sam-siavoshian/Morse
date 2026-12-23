// Morse, for native-view-unload-live.test.js: puts a button in the app, then
// waits to be killed. A press of it takes as many ms as the second argument.
import * as native from "../../../src/adapters/native/index.js";

const [pid, ms] = process.argv.slice(2).map(Number);
const target = { id: "press", name: "Press", pid, platform: "macos", kind: "native", owner: { isCurrentUser: true } };
let session;
try { session = await native.attach(target, {}); } catch (e) { console.log("SKIP " + e.message); process.exit(0); }
await session.apply({ kind: "native", id: "v", action: { kind: "view", anchor: { name: "toolbar" }, place: "end", elements: [
  { type: "button", id: "press", label: "Press", onClick: `var end = Date.now() + ${ms}; while (Date.now() < end) {} return view.set("said", "pressed");` },
  { type: "label", id: "said", text: "" }] } });
console.log("APPLIED");
setInterval(() => {}, 1000);
