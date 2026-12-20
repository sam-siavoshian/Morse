// The limits, kept in the store (store/memory.js or store/dynamo.js).
//
//   const guard = createGuard({ store, limits, now? })
//   await guard.ip(ip)                          per-IP limit on calls without a valid sign-in
//   await guard.rate(userId, { newRun, summary }) requests and steps (or summaries) a minute
//   await guard.spend({ userId, runId, account, summary?, reads? }) today's credits, everyone's spend, this request's steps and credits
//   await guard.runExists(userId, runId)        has this request started (its run record)?
//   await guard.openRun(userId, runId)          start it: written before its first model call
//   await guard.slot(userId, runId, items?)     one of the user's concurrent-run slots
//   spendReads(userId, runId) / slotReads(userId)  the reads behind spend and slot, to start
//                                               early, alongside other reads, and pass in
//   await guard.release(userId, runId)          give the slot back
//   await guard.record({ userId, runId, credits, usd })   after a step: add what it cost
//   await guard.usage(userId, getAccount)       today's credits against the day limit, and when it resets
//   await guard.ideas(userId)                   a batch of ideas: per minute, per day, and everyone's ideas spend
//   await guard.recordIdeas(usd)                after a batch: what it cost, in everyone's spend and the ideas'
//   steps: peek(key) / claim(key) / finish(key, bytes) / abandon(key)
//
// Each refusal is a Refusal from errors.js. Keys:
//   ip#<ip>#<minute>  rq#<user>#<minute>  st#<user>#<minute>  us#<user>#<minute>   rate counters (field n)
//   day#<user>#<date> credits used today (credits)
//   all#<date>        what OpenAI billed today, everyone (usd)
//   id#<user>#<minute>  idd#<user>#<date>   ideas batches a minute, a day (field n)
//   ideas#<date>      what the ideas cost today, everyone (usd; also counted in all#)
//   run#<user>#<run>  this request's steps, summaries and credits
//   slot#<user>#<i>   a concurrent-run slot: { runId, expiresAt }
//   step#<user>#<run>#<n>  one step: running (claimUntil) or done (body)
//
// The spend checks read before the step and add after it, so two steps that
// start together can go over a limit by at most one step each. The run and
// concurrency limits keep that to a couple of steps.

import { refuse } from "./errors.js";

export function createGuard({ store, limits, now = () => Date.now() }) {
  const minute = () => Math.floor(now() / 60_000);
  const day = () => new Date(now()).toISOString().slice(0, 10);
  const sec = () => Math.floor(now() / 1000);
  const minuteTtl = () => (minute() + 3) * 60;
  const dayTtl = () => sec() + 2 * 86_400;

  async function counter(key, max) {
    const { ok } = await store.add(key, { n: 1 }, { ttl: minuteTtl(), cap: { field: "n", max } });
    return ok;
  }

  // The day limit for this account: the lowest that applies.
  function dailyLimit(account) {
    const D = limits.user.dailyCredits;
    let limit = D.paid, kind = "paid";
    if (!account.paid && D.freeOnly < limit) { limit = D.freeOnly; kind = "freeOnly"; }
    const fresh = account.createdAt != null && now() - account.createdAt < limits.user.newAccountHours * 3_600_000;
    if (fresh && D.newAccount < limit) { limit = D.newAccount; kind = "newAccount"; }
    return { limit, kind };
  }

  const slotKeys = (userId) => Array.from({ length: limits.user.concurrentRuns }, (_, i) => `slot#${userId}#${i}`);

  return {
    dailyLimit,

    async ip(ip) {
      if (!(await counter(`ip#${ip || "unknown"}#${minute()}`, limits.ip.unauthenticatedPerMinute))) throw refuse.ipRate();
    },

    // A summary (older turns summarized) has its own, smaller allowance: it can't be
    // used to take steps past the step limits.
    async rate(userId, { newRun, summary = false }) {
      if (newRun && !(await counter(`rq#${userId}#${minute()}`, limits.user.requestsPerMinute))) throw refuse.requestRate();
      if (summary) { if (!(await counter(`sm#${userId}#${minute()}`, limits.user.summariesPerMinute))) throw refuse.summaryRate(); return; }
      if (!(await counter(`st#${userId}#${minute()}`, limits.user.stepsPerMinute))) throw refuse.stepRate();
    },

    spendReads(userId, runId) {
      return Promise.all([store.get(`all#${day()}`), store.get(`day#${userId}#${day()}`), store.get(`run#${userId}#${runId}`)]);
    },

    async spend({ userId, runId, account, summary = false, reads }) {
      const [all, today, run] = await (reads || this.spendReads(userId, runId));
      if ((all?.usd || 0) >= limits.global.dailyUsd) throw refuse.busy();
      const { limit, kind } = dailyLimit(account);
      if ((today?.credits || 0) >= limit) throw refuse.daily(kind);
      if (summary) { if ((run?.summaries || 0) >= limits.user.maxSummariesPerRequest) throw refuse.maxSummaries(limits.user.maxSummariesPerRequest); }
      else if ((run?.steps || 0) >= limits.user.maxStepsPerRequest) throw refuse.maxSteps(limits.user.maxStepsPerRequest);
      if ((run?.credits || 0) >= limits.user.maxCreditsPerRequest) throw refuse.maxRunCredits(limits.user.maxCreditsPerRequest);
      return { usedToday: today?.credits || 0, dailyLimit: limit };
    },

    // What the app's usage meter shows: today's credits against the day limit
    // that applies to this account, and when the day (UTC) starts again. It
    // only reads, so it can't move a limit. Its own rate comes first, so a
    // flood of calls never reaches the account lookup (getAccount).
    async usage(userId, getAccount) {
      if (!(await counter(`us#${userId}#${minute()}`, limits.user.usagePerMinute))) throw refuse.usageRate();
      const [today, account] = await Promise.all([store.get(`day#${userId}#${day()}`), getAccount()]);
      const { limit, kind } = dailyLimit(account);
      const d = new Date(now());
      const resetsAt = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1)).toISOString();
      return { used: Math.round((Number(today?.credits) || 0) * 100) / 100, limit, kind, resetsAt };
    },

    // Ideas are free to the person, so they have their own caps: a minute and a
    // day per person (counted when asked, so a refused one still counts), and
    // a share of everyone's spend. The global reads go first: when the ideas'
    // money is spent, nobody's counters move.
    async ideas(userId) {
      const [all, ideas] = await Promise.all([store.get(`all#${day()}`), store.get(`ideas#${day()}`)]);
      if ((all?.usd || 0) >= limits.global.dailyUsd || (ideas?.usd || 0) >= limits.global.ideasDailyUsd) throw refuse.ideasBusy();
      if (!(await counter(`id#${userId}#${minute()}`, limits.ideas.perMinute))) throw refuse.ideasRate();
      const { ok } = await store.add(`idd#${userId}#${day()}`, { n: 1 }, { ttl: dayTtl(), cap: { field: "n", max: limits.ideas.perDay } });
      if (!ok) throw refuse.ideasDaily();
    },

    async recordIdeas(usd) {
      await Promise.all([
        store.add(`all#${day()}`, { usd }, { ttl: dayTtl() }),
        store.add(`ideas#${day()}`, { usd }, { ttl: dayTtl() }),
      ]);
    },

    slotReads(userId) { return Promise.all(slotKeys(userId).map((k) => store.get(k))); },

    // items: what slotReads read. Every write is conditional, so items read a
    // moment earlier only decide which slot to try first.
    async slot(userId, runId, items) {
      const keys = slotKeys(userId);
      const lease = { runId, expiresAt: now() + limits.user.runLeaseSeconds * 1000 };
      const ttl = sec() + limits.user.runLeaseSeconds + 3600;
      items = await (items || this.slotReads(userId));
      const mine = items.findIndex((it) => it?.runId === runId);
      if (mine >= 0 && await store.put(keys[mine], lease, { ttl, when: { field: "runId", eq: runId } })) return;
      for (let i = 0; i < keys.length; i++) {
        const it = items[i];
        if (it && it.runId !== runId && !(it.expiresAt < now())) continue;
        if (await store.put(keys[i], lease, { ttl, when: { or: [{ absent: true }, { field: "expiresAt", lt: now() }] } })) return;
      }
      throw refuse.concurrent(limits.user.concurrentRuns);
    },

    async release(userId, runId) {
      await Promise.all(slotKeys(userId).map((k) => store.del(k, { when: { field: "runId", eq: runId } })));
    },

    // A request exists once its first call opened it. Labels on a step (role,
    // kind) never decide this: the record does.
    async runExists(userId, runId) { return (await store.get(`run#${userId}#${runId}`)) != null; },
    async openRun(userId, runId) { await store.add(`run#${userId}#${runId}`, { opened: 1 }, { ttl: dayTtl() }); },

    async record({ userId, runId, credits, usd, summary = false }) {
      await Promise.all([
        store.add(`all#${day()}`, { usd }, { ttl: dayTtl() }),
        store.add(`day#${userId}#${day()}`, { credits }, { ttl: dayTtl() }),
        store.add(`run#${userId}#${runId}`, summary ? { credits, summaries: 1 } : { credits, steps: 1 }, { ttl: dayTtl() }),
      ]);
    },

    // ---- steps, for retries
    async peek(key) { return store.get(key); },
    async claim(key) {
      return store.put(key, { state: "running", claimUntil: now() + limits.steps.claimSeconds * 1000 }, {
        ttl: sec() + limits.steps.keepSeconds,
        when: { or: [{ absent: true }, { field: "claimUntil", lt: now() }] },
      });
    },
    async finish(key, body) {
      await store.put(key, { state: "done", ...(body ? { body } : {}) }, { ttl: sec() + limits.steps.keepSeconds });
    },
    async abandon(key) { await store.del(key, { when: { field: "state", eq: "running" } }); },
  };
}

export default createGuard;
