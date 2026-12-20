// Every way the server refuses a step, in the plain words the app shows.
// The app shows `message` as it is; `code` is for the app's logic and tests.

export class Refusal extends Error {
  constructor(status, code, message, { retryAfter } = {}) {
    super(message);
    this.name = "Refusal";
    this.status = status;
    this.code = code;
    this.retryAfter = retryAfter;
  }
}

const r = (status, code, message, opts) => new Refusal(status, code, message, opts);

export const refuse = {
  // sign-in
  signIn: () => r(401, "sign_in", "Sign in to your Morse account again."),
  ipRate: () => r(429, "ip_rate", "Too many requests from your network. Try again in a minute.", { retryAfter: 60 }),
  suspended: () => r(403, "suspended", "Your Morse account is suspended. Contact Morse support to find out why."),
  noAccount: () => r(403, "no_account", "Morse can't find your account. Sign in again."),
  outOfCredits: () => r(402, "out_of_credits", "You're out of credits. Add credits in Morse's settings to keep going."),

  // per user
  requestRate: () => r(429, "request_rate", "You're sending requests too fast. Try again in a minute.", { retryAfter: 60 }),
  usageRate: () => r(429, "usage_rate", "Morse is checking your usage too often. Try again in a minute.", { retryAfter: 60 }),
  stepRate: () => r(429, "step_rate", "Morse is taking steps faster than your account allows. Try again in a minute.", { retryAfter: 60 }),
  concurrent: (n) => r(429, "concurrent", `You already have ${n} requests running. Wait for one to finish or stop it, then try again.`, { retryAfter: 30 }),
  maxSteps: (n) => r(429, "max_steps", `This request reached its limit of ${n} steps. Start a new request to keep going.`),
  maxSummaries: (n) => r(429, "max_summaries", `This request summarized its earlier work ${n} times, its limit. Start a new request to keep going.`),
  noRun: () => r(409, "no_run", "This step belongs to a request that hasn't started. Send your request again."),
  summaryRate: () => r(429, "summary_rate", "Morse is summarizing faster than your account allows. Try again in a minute.", { retryAfter: 60 }),
  maxRunCredits: (n) => r(429, "max_request_credits", `This request reached its limit of ${n} credits. Start a new request to keep going.`),
  daily: (kind) => r(429, "daily_credits", kind === "newAccount"
    ? "You've used today's limit for new accounts. It resets at midnight UTC."
    : kind === "freeOnly"
      ? "You've used today's limit. It resets at midnight UTC, or choose a plan in Morse's settings for a higher one."
      : "You've used today's limit. It resets at midnight UTC.", { retryAfter: 3600 }),

  // ideas (the empty box's examples; the app falls back to its own list on any of these)
  ideasRate: () => r(429, "ideas_rate", "Morse is asking for ideas too often. Try again in a minute.", { retryAfter: 60 }),
  ideasDaily: () => r(429, "ideas_daily", "That's all the new ideas for today. More tomorrow.", { retryAfter: 3600 }),
  ideasBusy: () => r(503, "ideas_busy", "Morse can't write new ideas right now. Try again later.", { retryAfter: 600 }),
  noIdeas: () => r(502, "no_ideas", "Morse's models didn't write any ideas. Try again."),

  // everyone
  busy: () => r(503, "busy", "Morse's models are busy right now. Try again later.", { retryAfter: 600 }),

  // the step itself
  badRequest: (why) => r(400, "bad_request", `Morse couldn't read this step: ${why}`),
  tooLarge: () => r(413, "too_large", "This request has grown too large to send. Start a new request."),
  tooManyImages: (n) => r(413, "too_many_images", `Too many pictures in one step. The most is ${n}.`),
  imageTooLarge: () => r(413, "image_too_large", "A picture is too large to send."),
  model: (label) => r(400, "model", `${label} isn't available. Pick another model.`),
  unknownModel: () => r(400, "model", "Pick one of Morse's models."),
  stepRunning: () => r(409, "step_running", "This step is already running. Wait a moment and try again."),
  stepGone: () => r(409, "step_gone", "This step already finished, but its answer wasn't kept. Start the request again."),
  notFound: () => r(404, "not_found", "Morse's server has no such page."),
  method: () => r(405, "method", "Morse's server doesn't take that kind of request here."),

  // upstream
  modelRejected: () => r(400, "model_rejected", "Morse's models couldn't read this request. Start a new request."),
  modelFailed: () => r(502, "model_failed", "Morse's models didn't answer. Try again."),
  modelTimeout: () => r(504, "model_timeout", "Morse's models took too long to answer. Try again."),
  accountsDown: () => r(503, "accounts_down", "Morse can't reach its account service right now. Try again in a minute.", { retryAfter: 60 }),
};

export default refuse;
