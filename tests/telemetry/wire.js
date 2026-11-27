// A fake network for src/telemetry: records every request the PostHog SDK
// makes (decoded, gunzipped) so tests can assert on exactly what would leave
// the computer. `offline: true` makes every request fail the way a dead
// network does.
import zlib from "node:zlib";
import path from "node:path";
import { tempDir } from "../helpers/home.js";
import { createTelemetry } from "../../src/telemetry/index.js";

export function fakeWire({ offline = false, status = 200 } = {}) {
  const requests = [];
  const wire = {
    requests,
    offline,
    attempts: 0,
    async transport(url, opts = {}) {
      wire.attempts++;
      if (wire.offline) throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND" } });
      let body = opts.body;
      if (typeof body !== "string") {
        const buf = Buffer.from(await new Response(body).arrayBuffer());
        body = (opts.headers?.["Content-Encoding"] === "gzip" ? zlib.gunzipSync(buf) : buf).toString("utf8");
      }
      requests.push({ url, body: JSON.parse(body), raw: body });
      return { status, text: async () => "{}", json: async () => ({}) };
    },
    // Every event that went out, across all batches.
    events: () => requests.flatMap((r) => r.body.batch || []),
    named: (name) => wire.events().filter((e) => e.event === name),
    rawText: () => requests.map((r) => r.raw).join("\n"),
  };
  wire.transport = wire.transport.bind(wire);
  return wire;
}

export const KEY = { key: "phc_test_project_key", host: "https://posthog.example.test" };

// A telemetry instance on the fake wire, with its own install-id file.
export function telemetryOn(wire, opts = {}) {
  const dir = tempDir("morse-tel-");
  return createTelemetry({ source: "service", config: KEY, transport: wire.transport, idFile: path.join(dir, "install-id"), ...opts });
}
