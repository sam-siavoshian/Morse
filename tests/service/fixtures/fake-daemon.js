// A daemon that starts the real service wired to the fakes, at the standard
// socket under MORSE_HOME. Used by the CLI integration test so `morse` talks to
// a real socket without the other build areas existing yet.
import { startDaemon } from "../../../src/service/index.js";
import { fakeComposition } from "../fakes.js";

startDaemon({ composition: fakeComposition({}) }).catch((e) => {
  console.error("fake daemon failed:", e?.message || e);
  process.exit(1);
});
