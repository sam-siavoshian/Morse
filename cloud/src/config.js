// Every limit Morse's hosted server enforces, in one place. Change a number
// here, or override it at deploy time with the MORSE_LIMITS environment
// variable (a JSON object with the same shape, merged over these defaults;
// the SAM template sets the global daily spend from a parameter that way).
//
// Credits: 1 credit = $0.01 to the person (src/agent/models.js CREDIT_USD).
// Money in "usd" fields is what OpenAI bills Morse, not what the person pays.

export const LIMITS = {
  // ---- per user
  user: {
    requestsPerMinute: 6,        // new requests (a run's first step) a minute
    stepsPerMinute: 40,          // model steps a minute, across all of the user's runs
    concurrentRuns: 2,           // runs open at once; a run holds its slot until it ends
    runLeaseSeconds: 600,        // a run that hasn't sent a step for this long gives its slot back
    maxStepsPerRequest: 60,      // the same number the app's tool loop stops at
    maxSummariesPerRequest: 12,  // older turns summarized (kind "summary"): charged, not steps, capped apart
    summariesPerMinute: 10,      // the same, a minute, across all of the user's runs
    usagePerMinute: 20,          // GET /v1/usage (the app's usage meter) a minute
    maxCreditsPerRequest: 1000,  // $10: stops a runaway loop
    dailyCredits: {
      paid: 5000,                // $50 a day for an account that has paid
      freeOnly: 200,             // an account that has only had free credits
      newAccount: 500,           // any account in its first day (newAccountHours)
    },
    newAccountHours: 24,
  },

  // ---- everyone together
  global: {
    dailyUsd: 300,               // OpenAI spend a day (UTC) across all users: past it, every step is refused
    ideasDailyUsd: 25,           // of that, what the empty box's ideas may spend a day (they're free to people)
  },

  // ---- the ideas the empty box types (POST /v1/ideas): free to the person, so capped hard
  ideas: {
    perMinute: 6,                // batches a minute, per user
    perDay: 120,                 // batches a day (UTC), per user (~$0.05 at most)
    maxRequestBytes: 16_000,     // the app's facts, as sent
    maxOutputTokens: 3000,       // reasoning included
    timeoutSeconds: 25,
  },

  // ---- calls with no valid sign-in, per IP address
  ip: {
    unauthenticatedPerMinute: 20,
  },

  // ---- what one step may carry
  input: {
    maxRequestBytes: 5_500_000,          // the body as sent (Lambda takes at most 6 MB)
    maxDecompressedBytes: 24_000_000,    // a gzip body, once unpacked
    maxItems: 2000,                      // conversation items
    maxTextChars: 1_500_000,             // conversation text, pictures not counted (~375K tokens)
    maxImages: 4,                        // pictures in one step (the app sends only the newest)
    maxImageChars: 4_000_000,            // one picture, as base64 (~3 MB)
    maxContextBytes: 64_000,             // the app facts the briefing is built from
  },

  // ---- the model call
  model: {
    allowed: null,                       // null: every available model in src/agent/models.js; or a list of ids
    maxOutputTokens: 32_000,             // per step
    timeoutSeconds: 840,                 // under Lambda's 900
  },

  // ---- step results kept for retries
  steps: {
    keepSeconds: 86_400,                 // a retried step within a day gets the same answer, not a second charge
    maxStoredBytes: 300_000,             // gzip'd; a bigger answer is not kept and its retry is refused
    claimSeconds: 900,                   // a step that is running blocks a duplicate for this long
  },
};

function merge(base, over) {
  if (!over || typeof over !== "object" || Array.isArray(over)) return base;
  const out = Array.isArray(base) ? [...base] : { ...base };
  for (const [k, v] of Object.entries(over)) {
    if (!(k in base)) throw new Error(`MORSE_LIMITS: unknown limit "${k}".`);
    const b = base[k];
    if (b && typeof b === "object" && !Array.isArray(b)) out[k] = merge(b, v);
    else if (k === "allowed") out[k] = v === null ? null : (Array.isArray(v) ? v.map(String) : (() => { throw new Error("MORSE_LIMITS: model.allowed must be a list or null."); })());
    else if (typeof v === "number" && Number.isFinite(v) && v >= 0) out[k] = v;
    else throw new Error(`MORSE_LIMITS: "${k}" must be a number.`);
  }
  return out;
}

/** The defaults with an override merged in (from MORSE_LIMITS, or an object in tests). */
export function loadLimits(override = process.env.MORSE_LIMITS) {
  const over = typeof override === "string" && override.trim() ? JSON.parse(override) : override;
  return merge(LIMITS, over || null);
}

export default LIMITS;
