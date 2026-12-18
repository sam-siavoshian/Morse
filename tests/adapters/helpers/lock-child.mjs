// One process taking the install lock (src/adapters/native/frida.js withLock)
// again and again, for the cross-process lock tests.
//   node lock-child.mjs <lockDir> <dir> <rounds> [hold]
// Each round, inside the lock: creates <dir>/inside exclusively (it fails if
// another process is inside too), logs its pid, waits a moment, removes it.
// hold: takes the lock once, says "held" on stdout, and never lets go.
// Prints {"ok":true} or {"ok":false,"error":…}.
import fs from "node:fs";
import path from "node:path";
import { withLock } from "../../../src/adapters/native/frida.js";

const [lockDir, dir, rounds, mode] = process.argv.slice(2);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const opts = { pollMs: 5, beatMs: 20, staleMs: 60_000, waitMs: 60_000 };
try {
  if (mode === "hold") {
    await withLock(lockDir, async () => { process.stdout.write("held\n"); await new Promise(() => setInterval(() => {}, 1000)); }, opts);
  }
  for (let i = 0; i < Number(rounds); i++) {
    await withLock(lockDir, async () => {
      const inside = path.join(dir, "inside");
      fs.writeFileSync(inside, String(process.pid), { flag: "wx" });
      fs.appendFileSync(path.join(dir, "log"), `${process.pid}\n`);
      await sleep(1 + Math.floor(Math.random() * 8));
      fs.unlinkSync(inside);
    }, opts);
  }
  process.stdout.write(JSON.stringify({ ok: true }));
} catch (e) {
  process.stdout.write(JSON.stringify({ ok: false, error: `${e.code || ""} ${e.message}` }));
}
