#!/usr/bin/env node
// Makes, or updates, Morse's PostHog dashboards: "Morse app", "Morse money" and
// "Morse website". Safe to run again: a dashboard is found by its name and a
// chart by its name on it, so nothing is made twice, and nothing else in the
// project is touched.
//
//   POSTHOG_PERSONAL_KEY=phx_… node infra/posthog/dashboards.mjs [--check]
//
// --check runs every chart's query and changes nothing.

const HOST = process.env.POSTHOG_APP_HOST || "https://us.posthog.com";
const PROJECT = process.env.POSTHOG_PROJECT || "252588";
const KEY = process.env.POSTHOG_PERSONAL_KEY || "";

const surface = (value) => ({ key: "surface", value: [value], operator: "exact", type: "event" });
const APP = [surface("app")], SITE = [surface("website")];
const is = (key, ...value) => ({ key, value, operator: "exact", type: "event" });
const ev = (event, extra = {}) => ({ kind: "EventsNode", event, name: event, ...extra });
const viz = (source) => ({ kind: "InsightVizNode", source });
const sql = (query, chart) => ({ kind: "DataVisualizationNode", source: { kind: "HogQLQuery", query: query.trim() }, ...(chart && { display: chart }) });
const trend = (series, { by, from = "-30d", interval = "day", display = "ActionsLineGraph", properties = APP, formula, max = 25 } = {}) => viz({
  kind: "TrendsQuery", series, interval, dateRange: { date_from: from }, properties,
  trendsFilter: { display, ...(formula && { formula }) },
  ...(by && { breakdownFilter: { breakdown: by, breakdown_type: "event", breakdown_limit: max } }),
});
const funnel = (events, { by, days = 14, from = "-90d", properties = APP } = {}) => viz({
  kind: "FunnelsQuery", series: events, dateRange: { date_from: from }, properties,
  funnelsFilter: { funnelWindowInterval: days, funnelWindowIntervalUnit: "day", funnelVizType: "steps" },
  ...(by && { breakdownFilter: { breakdown: by, breakdown_type: "event" } }),
});
const retention = (event, { period = "Week", total = 9, start = event, type = "retention_recurring", properties = APP } = {}) => viz({
  kind: "RetentionQuery", properties, dateRange: { date_from: period === "Week" ? "-9w" : "-14d" },
  retentionFilter: { period, totalIntervals: total, retentionType: type, targetEntity: { id: start, name: start, type: "events" }, returningEntity: { id: event, name: event, type: "events" } },
});
const people = (event, math) => ev(event, { math });
const sum = (event, prop, extra = {}) => ev(event, { math: "sum", math_property: prop, custom_name: extra.name, ...(extra.properties && { properties: extra.properties }) });
const NEW = { properties: [is("already_installed", "false")] };

// "Active" is opening the bar over an app: Morse itself starts with the
// computer, so it running says nothing about anyone using it.
const DASHBOARDS = [
  { name: "Morse app", description: "How people use the desktop app. Every chart is the app only (surface = app).", charts: [
    ["Weekly active people", "People who opened the bar in the last 7 days", trend([people("overlay_opened", "weekly_active")], { from: "-90d" })],
    ["Daily active people by computer", "Mac, Windows and Linux", trend([people("overlay_opened", "dau")], { by: "platform" })],
    ["Active people this month by computer", "", trend([people("overlay_opened", "dau")], { by: "platform", display: "ActionsPie", interval: "month" })],
    ["New installs by computer", "First time Morse reports from a computer, without people who only updated", trend([ev("app_installed", NEW)], { by: "platform", display: "ActionsBar" })],
    ["Weekly retention", "Of the people who opened the bar in a week, who comes back", retention("overlay_opened")],
    ["Do new people come back", "From the day they installed, by day", retention("overlay_opened", { period: "Day", total: 14, start: "app_installed", type: "retention_first_time" })],
    ["Days a week people use it", "", viz({ kind: "StickinessQuery", series: [ev("overlay_opened")], interval: "day", dateRange: { date_from: "-7d" }, properties: APP })],
    ["From opening the bar to a kept feature", "", funnel([ev("overlay_opened"), ev("request_sent"), ev("change_kept")], { days: 1, from: "-30d" })],
    ["From install to a first kept feature", "", funnel([ev("app_installed", NEW), ev("overlay_opened"), ev("request_sent"), ev("change_kept")], { by: "platform" })],
    ["What people ask for", "The kind of request, worked out on their computer", trend([ev("request_sent")], { by: "request_kind", display: "ActionsBarValue" })],
    ["What gets kept", "By kind of request", sql(`
SELECT properties.request_kind AS kind, count() AS requests, count(DISTINCT person_id) AS people,
  round(100 * countIf(properties.outcome = 'kept') / count(), 1) AS kept_percent,
  round(100 * countIf(properties.outcome = 'failed') / count(), 1) AS failed_percent,
  round(avg(toFloat(properties.duration_ms)) / 60000, 1) AS minutes,
  round(avg(toFloat(properties.cost_usd)), 3) AS cost_usd_each
FROM events WHERE event = 'run_finished' AND properties.surface = 'app' AND timestamp >= now() - INTERVAL 30 DAY
GROUP BY kind ORDER BY requests DESC`)],
    ["How requests end", "", trend([ev("run_finished")], { by: "outcome", display: "ActionsBar" })],
    ["Why requests fail", "", trend([ev("run_finished", { properties: [is("outcome", "failed")] })], { by: "error_category", display: "ActionsBarValue" })],
    ["Requests per active person", "A day", trend([ev("request_sent"), people("request_sent", "dau")], { formula: "A/B" })],
    ["Models used", "", trend([ev("run_finished")], { by: "model", display: "ActionsBarValue" })],
    ["Pages of the Morse window", "", trend([ev("window_opened")], { by: "page", display: "ActionsBarValue" })],
    ["Versions in use", "", trend([people("app_opened", "dau")], { by: "app_version", display: "ActionsAreaGraph" })],
    ["Crashes by computer", "", trend([ev("$exception")], { by: "platform", display: "ActionsBar" })],
  ] },
  { name: "Morse money", description: "What Morse costs, what people pay and who pays. App only. Stripe stays the source for accounting.", charts: [
    ["Paid by people", "Dollars a week, plans and packs", trend([sum("payment_received", "amount_usd")], { by: "kind", from: "-180d", interval: "week", display: "ActionsBar" })],
    ["What Morse's models cost", "Dollars a day", trend([sum("run_finished", "cost_usd", { name: "Cost" }), sum("run_finished", "revenue_usd", { name: "Credits used, in dollars" })])],
    ["Cost by model", "", trend([sum("run_finished", "cost_usd")], { by: "model", display: "ActionsBarValue" })],
    ["Average cost of a request", "Dollars", trend([ev("run_finished", { math: "avg", math_property: "cost_usd" })])],
    ["People who paid", "A week", trend([people("payment_received", "dau")], { from: "-180d", interval: "week" })],
    ["From install to paying", "Within 60 days", funnel([ev("app_installed"), ev("signed_in"), ev("request_sent"), ev("checkout_opened"), ev("payment_received")], { days: 60, from: "-180d" })],
    ["How long until people pay", "Days from the first time Morse reported to the first payment. Only people who were new when reports began, so the start is real", sql(`
SELECT count() AS payers, round(quantile(0.5)(days), 1) AS median_days, round(avg(days), 1) AS average_days,
  countIf(days <= 1) AS within_a_day, countIf(days <= 7) AS within_a_week, countIf(days <= 30) AS within_a_month
FROM (
  SELECT person_id,
    dateDiff('minute', minIf(timestamp, event = 'app_installed'), minIf(timestamp, event = 'payment_received')) / 1440 AS days
  FROM events WHERE event IN ('app_installed', 'payment_received') AND properties.surface = 'app'
  GROUP BY person_id
  HAVING countIf(event = 'payment_received') > 0 AND countIf(event = 'app_installed' AND toString(properties.already_installed) = 'false') > 0
)`)],
    ["Who pays", "One row a person: what they paid, what they cost, and their computer. The id is their Morse account's", sql(`
SELECT any(p.distinct_id) AS account, round(sum(p.paid), 2) AS paid_usd, sum(p.payments) AS payments, any(p.first_paid) AS first_paid,
  any(p.platform) AS computer, any(p.plan) AS plan, round(sum(p.cost), 2) AS cost_usd, sum(p.requests) AS requests, any(p.last_seen) AS last_seen
FROM (
  SELECT person_id, argMaxIf(distinct_id, timestamp, event = 'payment_received') AS distinct_id,
    sumIf(toFloat(properties.amount_usd), event = 'payment_received') - sumIf(toFloat(properties.amount_usd), event = 'payment_refunded') AS paid,
    countIf(event = 'payment_received') AS payments, minIf(timestamp, event = 'payment_received') AS first_paid,
    argMax(properties.platform, timestamp) AS platform, argMaxIf(properties.plan, timestamp, event = 'overlay_opened') AS plan,
    sumIf(toFloat(properties.cost_usd), event = 'run_finished') AS cost, countIf(event = 'request_sent') AS requests, max(timestamp) AS last_seen
  FROM events WHERE properties.surface = 'app' GROUP BY person_id HAVING payments > 0
) AS p GROUP BY p.person_id ORDER BY paid_usd DESC LIMIT 200`)],
    ["Who costs the most", "Last 30 days", sql(`
SELECT person_id, argMax(properties.plan, timestamp) AS plan, argMax(properties.platform, timestamp) AS computer, count() AS requests,
  round(sum(toFloat(properties.cost_usd)), 2) AS cost_usd, round(sum(toFloat(properties.credits)), 0) AS credits_used
FROM events WHERE event = 'run_finished' AND properties.surface = 'app' AND timestamp >= now() - INTERVAL 30 DAY
GROUP BY person_id ORDER BY cost_usd DESC LIMIT 100`)],
    ["What people buy", "", trend([ev("payment_received")], { by: "offer", from: "-180d", display: "ActionsBarValue" })],
    ["Paying by computer", "Dollars", trend([sum("payment_received", "amount_usd")], { by: "platform", from: "-180d", display: "ActionsPie" })],
    ["Ran out of credits", "People who could buy more", trend([people("credits_ran_out", "dau")], { by: "plan" })],
    ["Refunds", "Dollars", trend([sum("payment_refunded", "amount_usd")], { from: "-180d", interval: "week", display: "ActionsBar" })],
  ] },
  { name: "Morse website", description: "trymorse.xyz only (surface = website).", charts: [
    ["Visitors", "", trend([people("$pageview", "dau")], { properties: SITE })],
    ["Weekly visitors", "", trend([people("$pageview", "weekly_active")], { properties: SITE, from: "-90d" })],
    ["From visit to install command", "In one day", funnel([ev("$pageview"), ev("install_command_copied")], { properties: SITE, days: 1, from: "-30d" })],
    ["Install commands copied", "By the visitor's computer", trend([ev("install_command_copied"), ev("agent_prompt_copied")], { properties: SITE, by: "platform", display: "ActionsBar" })],
    ["Pages", "", trend([ev("$pageview")], { properties: SITE, by: "$pathname", display: "ActionsBarValue" })],
    ["Where visitors come from", "", trend([people("$pageview", "dau")], { properties: SITE, by: "$referring_domain", display: "ActionsBarValue" })],
    ["Countries", "", trend([people("$pageview", "dau")], { properties: SITE, by: "$geoip_country_name", display: "ActionsBarValue" })],
    ["Visitors by computer", "", trend([people("$pageview", "dau")], { properties: SITE, by: "platform", display: "ActionsPie", interval: "month" })],
    ["Weekly retention of visitors", "", retention("$pageview", { properties: SITE })],
    ["Install commands copied, and new installs", "A day. A visitor can't be followed into the app, so compare the two totals", sql(`
SELECT toDate(timestamp) AS day, countIf(event = 'install_command_copied') AS commands_copied,
  countIf(event = 'app_installed' AND toString(properties.already_installed) = 'false') AS new_installs
FROM events WHERE event IN ('install_command_copied', 'app_installed') AND properties.surface IN ('website', 'app') AND timestamp >= now() - INTERVAL 30 DAY
GROUP BY day ORDER BY day DESC`)],
  ] },
];

async function api(method, path, body) {
  const res = await fetch(`${HOST}/api/projects/${PROJECT}/${path}`, { method, headers: { "Content-Type": "application/json", ...(KEY && { Authorization: `Bearer ${KEY}` }) }, ...(body && { body: JSON.stringify(body) }) });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${text.slice(0, 400)}`);
  return text ? JSON.parse(text) : null;
}

async function inTurn(items, fn, atOnce = 3) {
  const queue = [...items];
  await Promise.all(Array.from({ length: atOnce }, async () => { while (queue.length) await fn(queue.shift()); }));
}

if (process.argv.includes("--check")) {
  let bad = 0;
  await inTurn(DASHBOARDS.flatMap((d) => d.charts.map(([name, , query]) => ({ at: `${d.name} / ${name}`, query }))), async ({ at, query }) => {
    try { const r = await api("POST", "query/", { query: query.source, refresh: "force_blocking" }); console.log(`ok    ${at}  (${r.results?.length ?? "?"} rows)`); }
    catch (e) { bad++; console.log(`FAIL  ${at}\n      ${e.message}`); }
  });
  process.exitCode = bad ? 1 : 0;
} else {
  const existing = (await api("GET", "dashboards/?limit=200")).results;
  for (const d of DASHBOARDS) {
    const found = existing.find((x) => x.name === d.name && !x.deleted);
    const board = found || await api("POST", "dashboards/", { name: d.name, description: d.description, pinned: true });
    const had = new Map(((await api("GET", `dashboards/${board.id}/`)).tiles || []).filter((t) => t.insight).map((t) => [t.insight.name, t.insight.id]));
    for (const [name, description, query] of d.charts) {
      const body = { name, description, query, dashboards: [board.id], saved: true };
      if (had.has(name)) await api("PATCH", `insights/${had.get(name)}/`, body); else await api("POST", "insights/", body);
    }
    console.log(`${d.name}: ${d.charts.length} charts  ${HOST}/project/${PROJECT}/dashboard/${board.id}`);
  }
}
