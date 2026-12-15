// How long one steady watcher pass takes with many saved mods.
//   N=500 node tests/perf/watcher-bench.js     (N mods, P processes, A apps)

import path from "node:path"; import os from "node:os"; import { promises as fs } from "node:fs";
import { performance } from "node:perf_hooks";
import { createWatcher } from "../../src/service/watcher.js";
import { createAttachments } from "../../src/service/attach.js";
import { fakeComposition, fakeTarget } from "../service/fakes.js";
import { createMod, matchFor } from "../../src/mods/index.js";
const N = Number(process.env.N || 100), P = Number(process.env.P || 400), A = Number(process.env.A || 60);
const med = (a) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)];
const dir = await fs.mkdtemp(path.join(os.tmpdir(), "morse-wb-"));
const apps = Array.from({ length: A }, (_, i) => fakeTarget({ name: `App${i}`, id: `app:${i}`, pid: 10000 + i * 10, pids: [10000 + i * 10, 10000 + i * 10 + 1, 10000 + i * 10 + 2], exe: `/opt/app${i}/bin/app${i}` }));
const comp = fakeComposition({ dir, targets: apps });
const procs = [{ pid: 1, ppid: 0, exe: "/sbin/init", cmd: "/sbin/init" }];
for (const a of apps) for (const pid of a.pids) procs.push({ pid, ppid: pid === a.pid ? 1 : a.pid, exe: a.exe, cmd: a.exe + (pid === a.pid ? "" : " --type=renderer") });
for (let i = procs.length; i < P; i++) procs.push({ pid: 50000 + i, ppid: 1, exe: `/usr/lib/daemon${i}`, cmd: `/usr/lib/daemon${i}` });
comp.targets.processes = async () => procs.map((p) => ({ ...p }));
for (let i = 0; i < N; i++) await comp.mods.save(createMod({ request: `m${i}`, title: `M${i}`, parts: [{ kind: "web", css: `.a${i}{}` }], match: matchFor(apps[i % Math.min(A, 10)]), active: true }));
const attachments = createAttachments({ comp });
const w = createWatcher({ comp, attachments, interval: 1e9, platform: "linux" });
await w.tick(); // apply all
const a = [];
for (let i = 0; i < 40; i++) { const t = performance.now(); await w.tick(); a.push(performance.now() - t); }
console.log(`N=${N} P=${P} A=${A}: steady pass med ${med(a).toFixed(2)} ms, tracked ${w.tracked}, list() calls ${comp.targets._calls.list}`);
await w.stop(); await fs.rm(dir, { recursive: true, force: true });
