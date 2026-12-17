// One process installing or loading Frida on demand, for the cross-process
// tests in tests/adapters/frida-install.test.js.
//   node frida-install-child.mjs <home> <pins> <execPath> <counter> [hang|noinstall]
// Prints {"ok":true,"binding":…,"loadedFrom":…,"native":[…],"progress":[…]}
// or {"ok":false,"error":…,"native":[…],"progress":[…]}.
import { ensureFrida } from "../../../src/adapters/native/frida.js";
import { fakeFetch, fakeNative, fakeNpm } from "./frida-fakes.mjs";

const [home, pinsDir, execPath, counter, mode] = process.argv.slice(2);
const progress = [];
const loadNative = fakeNative();
const native = () => loadNative.calls.map((c) => c.bytes.toString("utf8"));
try {
  const mod = await ensureFrida({
    home, pinsDir, execPath, useBundled: false, log: () => {}, loadNative,
    install: mode !== "noinstall",
    progress: (l) => progress.push(l),
    runNpm: fakeNpm({ counter, delayMs: 300 }),
    fetchImpl: fakeFetch({ counter, hang: mode === "hang" }),
    lockOpts: { pollMs: 50, beatMs: 100 },
  });
  process.stdout.write(JSON.stringify({ ok: true, binding: mod.binding, loadedFrom: mod.loadedFrom, native: native(), progress }));
} catch (e) {
  process.stdout.write(JSON.stringify({ ok: false, error: e.message, native: native(), progress }));
}
