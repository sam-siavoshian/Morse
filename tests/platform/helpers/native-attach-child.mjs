// Child process for the live attach-to-running native test (Frida keeps the
// event loop alive, so the cycle runs here and exits; the parent reads the
// RESULT line). Arguments: the pid of a running program the parent started,
// and the file that program appends "[t] qty=Q total=$T" lines to. The
// program's compute_total(base, qty) is an exported symbol of its own binary.
import { readFileSync } from "node:fs";
import * as native from "../../../src/adapters/native/index.js";
import { loadFrida } from "../../../src/adapters/native/session.js";
import { fromPid } from "../../../src/targets/index.js";

const [pid, outFile] = [Number(process.argv[2]), process.argv[3]];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const done = (o) => { process.stdout.write("RESULT " + JSON.stringify(o) + "\n"); process.exit(0); };
const lines = () => readFileSync(outFile, "utf8").trim().split("\n");
// The total for qty=3 printed after `from` lines.
const totalFor3 = async (from) => {
  for (let i = 0; i < 40; i++) {
    const hit = lines().slice(from).find((l) => /qty=3 /.test(l));
    if (hit) return Number(/\$(\d+)/.exec(hit)[1]);
    await sleep(100);
  }
  return null;
};

try {
  if (!(await loadFrida({ install: false }))) done({ skip: "frida not installed" });
  const target = fromPid(pid);
  if (target.error) done({ error: target.error });
  const probe = await native.probe(target);
  if (!probe.ok) done({ refused: probe.reason, signing: target.signing });
  let session;
  try { session = await native.attach(target); }
  catch (e) { done({ attachError: e.message, signing: target.signing }); }
  const mods = await session.inspect({ what: "modules" });
  const main = mods[0];
  const magic = (await session.inspect({ what: "read", address: main.base, length: 4 })).hex;
  const rep = await session.apply({ kind: "native", target: { kind: "export", module: main.name, symbol: "compute_total" },
    action: { kind: "replace", retType: "int", argTypes: ["int", "int"], body: "var t=args[0]*args[1];if(args[1]>=3)t=Math.floor(t*0.8);return t;" } });
  const discounted = await totalFor3(lines().length);
  await session.revert(rep.handle);
  const restored = await totalFor3(lines().length);
  await session.detach();
  await sleep(300);
  let alive = true; try { process.kill(pid, 0); } catch { alive = false; }
  done({ probe: probe.reason, modules: mods.length, main: main.name, magic, discounted, restored, alive, signing: target.signing });
} catch (e) {
  done({ error: e?.stack || String(e) });
}
