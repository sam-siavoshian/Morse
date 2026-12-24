#!/usr/bin/env node
// Follows one release run (.github/workflows/release.yml) to its end, and gets
// it a Mac quickly.
//
//   node scripts/release-follow.mjs v2.1.31             follow; never approves anything
//   node scripts/release-follow.mjs v2.1.31 --sign      approve the signing steps, stop when it's ready to publish
//   node scripts/release-follow.mjs v2.1.31 --publish   approve publishing too, end when it's out
//
// Run it with --sign as soon as the tag is pushed, so everything slow is over
// before anyone says yes. Publishing is then one short job.
//
// Why it asks for a Mac again: GitHub gives a waiting job a machine in its
// first seconds, or looks again only after 5 and 10 minutes, and gives up at
// 15 ("The job was not acquired by Runner"). A new request is looked at right
// away. So a run in which every open job is still without a machine after a
// short while is cancelled and its missing jobs are started again; what is
// done stays done. A run is never cancelled while a job runs or an approval is
// open, nor once the signing of updates or publishing has begun.
//
// It approves only steps of the `release` environment, only in the run for this
// tag, and only while that run is on the commit the tag names here.

import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const REPO = "sam-siavoshian/Morse";
const PUBLISH = "Publish the GitHub release";
const SIGNING = ["Sign and package for macOS", "Sign for Windows", "Sign the update packages"];
// Waiting for a machine may be cut short only here: these jobs change nothing outside their run.
const RESTARTABLE = (name) => /^Build \(/.test(name) || name === "Sign and package for macOS" || name === "Sign for Windows";
const ENDED_FINE = new Set(["success", "skipped"]);

const noMachine = (j) => !j.runner && !j.steps;

/**
 * What to do next, from what GitHub says. Touches nothing.
 * run: { status, conclusion, sha }, jobs: [{ name, status, conclusion, runner, steps }],
 * waited: seconds the open jobs have been without a machine, asked: fresh requests so far,
 * ours: this script cancelled this try itself. Only then is a try whose later jobs are
 * cancelled too started again: GitHub's own giving up leaves them "skipped", so without
 * it, a person has cancelled the release, and it stays cancelled.
 * → { do: "wait"|"approve"|"ready"|"cancel"|"again"|"done"|"stop", why? }
 */
export function decide({ run, jobs, commit, sign = false, publish = false, waited = 0, patience = 50, asked = 0, limit = 30, ours = false }) {
  if (run.sha !== commit) return { do: "stop", why: `the run is on ${String(run.sha).slice(0, 12)}, the tag names ${String(commit).slice(0, 12)}` };
  if (run.status === "completed") {
    if (run.conclusion === "success") {
      // A run started by hand without "Upload" ends well too, and publishes nothing.
      const out = jobs.some((j) => j.name === PUBLISH && j.conclusion === "success");
      return out ? { do: "done" } : { do: "stop", why: "the run ended without publishing" };
    }
    const bad = jobs.filter((j) => !ENDED_FINE.has(j.conclusion));
    const real = bad.find((j) => j.conclusion !== "cancelled" || (RESTARTABLE(j.name) ? !ours && !noMachine(j) : !ours || !noMachine(j)));
    if (real) return { do: "stop", why: `${real.name}: ${real.conclusion}${real.conclusion === "cancelled" ? " (to go on with it: gh run rerun <id> --failed, then this again)" : ""}` };
    if (!bad.some((j) => RESTARTABLE(j.name))) return { do: "stop", why: `the run ended (${run.conclusion}) and no job says why` };
    return asked < limit ? { do: "again" } : { do: "stop", why: `no machine after ${limit} fresh requests` };
  }
  const open = jobs.filter((j) => j.status !== "completed");
  const waiting = open.filter((j) => j.status === "waiting");
  if (waiting.length) {
    const unknown = waiting.find((j) => j.name !== PUBLISH && !SIGNING.includes(j.name));
    if (unknown) return { do: "stop", why: `${unknown.name} asks for an approval this script doesn't know` };
    // One approval covers every step waiting at that moment, so publishing needs its own yes whatever else waits.
    if (waiting.some((j) => j.name === PUBLISH)) return publish ? { do: "approve" } : { do: "ready" };
    return sign || publish ? { do: "approve" } : { do: "wait", why: "the signing steps wait for an approval (--sign)" };
  }
  const stuck = open.length > 0 && open.every((j) => j.status === "queued" && noMachine(j) && RESTARTABLE(j.name));
  if (stuck && waited >= patience && asked < limit) return { do: "cancel" };
  return { do: "wait", stuck };
}

const run = (cmd, args) => execFileSync(cmd, args, { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const api = (route, ...args) => run("gh", ["api", `repos/${REPO}/${route}`, ...args]);

function read(id) {
  const r = JSON.parse(api(`actions/runs/${id}`));
  const { jobs } = JSON.parse(api(`actions/runs/${id}/jobs?per_page=100`));
  return {
    run: { status: r.status, conclusion: r.conclusion, sha: r.head_sha, attempt: r.run_attempt },
    jobs: jobs.map((j) => ({ name: j.name, status: j.status, conclusion: j.conclusion, runner: j.runner_name || "", steps: (j.steps || []).length })),
  };
}

// Everything that touches GitHub, for one run.
const github = (id, tag) => ({
  read: () => read(id),
  approve(fresh) {
    const envs = JSON.parse(api(`actions/runs/${id}/pending_deployments`)).filter((p) => p.environment.name === "release");
    if (!fresh()) return false;
    for (const e of envs) api(`actions/runs/${id}/pending_deployments`, "-X", "POST", "-F", `environment_ids[]=${e.environment.id}`, "-f", "state=approved", "-f", `comment=Release ${tag}`);
    return envs.length > 0;
  },
  cancel: () => run("gh", ["run", "cancel", String(id), "--repo", REPO]),
  rerun: () => run("gh", ["run", "rerun", String(id), "--repo", REPO, "--failed"]),
  sleep: (s) => new Promise((r) => setTimeout(r, s * 1000)),
  now: () => Date.now() / 1000,
  say: (text) => console.log(`${new Date().toTimeString().slice(0, 8)} ${text}`),
});

/** Follows the run until it is out ("done") or waits for the yes ("ready"); throws when it can't go on. */
export async function follow({ io, commit, sign = false, publish = false, hours = 3 }) {
  let since = 0, asked = 0, failures = 0, last = "", cancelled = 0, restarted = 0;
  const end = io.now() + hours * 3600;
  const look = (seen, waited) => decide({ ...seen, commit, sign, publish, waited, asked, ours: cancelled === seen.run.attempt });
  while (io.now() < end) {
    try {
      const seen = io.read();
      // GitHub shows the old try for a moment after a new one was asked for.
      if (seen.run.attempt <= restarted) { await io.sleep(4); continue; }
      const next = look(seen, since ? io.now() - since : 0);
      const text = seen.jobs.filter((j) => j.status !== "completed").map((j) => `${j.name} (${j.status})`).join(", ") || seen.run.status;
      const line = `try ${seen.run.attempt}: ${text}${next.do === "wait" && next.why ? `: ${next.why}` : ""}`;
      if (line !== last) { io.say(line); last = line; }
      if (next.do === "done" || next.do === "ready") return next.do;
      if (next.do === "stop") throw Object.assign(new Error(next.why), { final: true });
      if (next.do === "approve" || next.do === "cancel") {
        // Look again right before. An approval covers whatever waits when it arrives, so what
        // was read may not be older than a few seconds: a laptop can sleep between the two.
        const at = io.now();
        const again = look(io.read(), next.do === "cancel" ? Infinity : 0);
        const fresh = () => io.now() - at < 10;
        if (again.do === next.do && fresh()) {
          if (next.do === "approve") { if (io.approve(fresh)) io.say("approved"); }
          else { io.cancel(); cancelled = seen.run.attempt; }
        }
        since = 0;
      } else if (next.do === "again") {
        io.rerun();
        asked++; restarted = seen.run.attempt; since = 0;
        io.say(`asked for a machine again (${asked})`);
      } else since = next.stuck ? since || io.now() : 0;
      failures = 0;
    } catch (e) {
      if (e.final) throw e;
      const why = String(e.stderr || e.message).trim();
      io.say(`GitHub said no: ${why}`);
      if (++failures >= 8) throw new Error(`GitHub said no ${failures} times in a row: ${why}`);
      await io.sleep(6);
    }
    await io.sleep(4);
  }
  throw new Error(`${hours} hours are over and the run hasn't ended`);
}

async function main(argv) {
  const tag = argv.find((a) => !a.startsWith("--"));
  const unknown = argv.find((a) => a.startsWith("--") && !["--sign", "--publish"].includes(a));
  if (!/^v\d+\.\d+\.\d+$/.test(tag || "") || unknown) throw new Error("usage: release-follow.mjs v<version> [--sign | --publish]");
  const commit = run("git", ["rev-parse", `refs/tags/${tag}^{commit}`]);
  const found = JSON.parse(api(`actions/workflows/release.yml/runs?branch=${tag}&head_sha=${commit}&per_page=1`)).workflow_runs[0];
  if (!found) throw new Error(`no release run for ${tag} (${commit.slice(0, 12)}): push the tag first`);
  const io = github(found.id, tag);
  io.say(`${tag}, ${commit.slice(0, 12)}: ${found.html_url}`);
  const how = await follow({ io, commit, sign: argv.includes("--sign"), publish: argv.includes("--publish") });
  io.say(how === "done" ? `${tag} is out` : `${tag} is built, signed and ready. To publish it: bun run release:follow ${tag} --publish`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((e) => { console.error(`release-follow: ${e.message}`); process.exit(1); });
}
