// Runs persisted jobs when they fall due: one-off jobs from ctx.jobs.schedule
// and the recurring ones a manifest declares in "schedules". Jobs live in
// server.sqlite, so they survive a restart; a job that was running when the
// server stopped runs again (at-least-once). A failed job is retried with
// exponential backoff up to its attempt limit. At most PER_FEATURE jobs of one
// feature run at once, so one long job does not hold up the rest.

const MAX_SLEEP_MS = 60_000;
const BLOCKED_RECHECK_MS = 5_000;
const PRUNE_EVERY_MS = 3_600_000;
const PER_FEATURE = 4;

export class Scheduler {
  constructor({ db, registry, log, retryBaseMs = 5_000 }) {
    this.db = db;
    this.registry = registry;
    this.log = log || (() => {});
    this.retryBaseMs = retryBaseMs;
    this.timer = null;
    this.busy = new Map(); // feature id -> jobs running
    this.running = new Set(); // job promises, awaited on stop
    this.stopped = true;
    this.lastPrune = 0;
  }

  start() {
    this.stopped = false;
    this.db.recoverInterruptedJobs();
    this.wake();
  }

  // Call before stopping the features; their stop ends any job still running.
  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    return Promise.allSettled([...this.running]);
  }

  // Something changed (a job was scheduled, a feature came up): look again now.
  wake() {
    if (this.stopped) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.#tick(), 0);
  }

  #arm(blocked) {
    if (this.stopped) return;
    const next = this.db.nextDueAt();
    let delay = next == null ? MAX_SLEEP_MS : Math.max(0, next - Date.now());
    if (blocked) delay = Math.max(delay, BLOCKED_RECHECK_MS);
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.#tick(), Math.min(delay, MAX_SLEEP_MS));
  }

  #tick() {
    if (this.stopped) return;
    let blocked = false;
    try {
      const now = Date.now();
      if (now - this.lastPrune > PRUNE_EVERY_MS) { this.db.prune(); this.lastPrune = now; }
      for (const row of this.db.dueJobs(now)) {
        const sup = this.registry.get(row.feature);
        if ((this.busy.get(row.feature) || 0) >= PER_FEATURE || !sup || ["failed", "disabled", "stopped"].includes(sup.state)) { blocked = true; continue; }
        if (!this.db.claimJob(row.id)) continue;
        row.attempt += 1;
        this.busy.set(row.feature, (this.busy.get(row.feature) || 0) + 1);
        const p = this.#run(sup, row).finally(() => { this.busy.set(row.feature, this.busy.get(row.feature) - 1); this.running.delete(p); this.wake(); });
        this.running.add(p);
      }
    } catch (e) { this.log(`scheduler: ${e.message}`); }
    this.#arm(blocked);
  }

  async #run(sup, row) {
    let out;
    try {
      out = await sup.runJob({ id: row.id, job: row.job, payload: JSON.parse(row.payload), key: row.key, attempt: row.attempt, scheduledAt: row.run_at }).done;
    } catch (e) { out = { ok: false, error: e.message }; }
    // Shutting down: hand it back, so the next start runs it again without
    // spending one of its attempts.
    if (this.stopped && !out.ok) { try { this.db.releaseJob(row.id); } catch {} return; }
    if (!out.ok) sup.log("error", `job ${row.job} (${row.id}) attempt ${row.attempt}/${row.max_attempts} failed: ${out.error}`);
    const retryAt = Date.now() + Math.min(3_600_000, this.retryBaseMs * 2 ** (row.attempt - 1));
    try { this.db.finishJob(row, { ok: out.ok, result: out.result, error: out.error, retryAt }); }
    catch (e) { this.log(`scheduler: could not record job ${row.id}: ${e.message}`); }
  }
}
