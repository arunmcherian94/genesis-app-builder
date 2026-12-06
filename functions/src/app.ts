// The Express app behind the `api` Cloud Function. Built by a factory so
// tests can run it with supertest, without the Functions runtime.
import cors from "cors";
import express, { type Express } from "express";

import { loadSpikeConfig, type Config } from "./config.js";
import { createSpikesRouter } from "./spikes.js";

/** What `*` in an allowed-origin pattern may match: one DNS-label fragment. */
const WILDCARD_FRAGMENT = "[a-z0-9-]+";

/**
 * Compiles the allow-list into a predicate. An entry is an exact origin, or
 * a pattern where each `*` matches `[a-z0-9-]+` (never a dot, so it cannot
 * span labels: `https://*-sandpack.codesandbox.io` does not match
 * `https://x.y-sandpack.codesandbox.io`).
 */
export function createOriginMatcher(allowed: readonly string[]): (origin: string) => boolean {
  const exact = new Set<string>();
  const patterns: RegExp[] = [];
  for (const entry of allowed) {
    if (entry.includes("*")) {
      const source = entry
        .split("*")
        .map((part) => part.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&"))
        .join(WILDCARD_FRAGMENT);
      patterns.push(new RegExp(`^${source}$`));
    } else {
      exact.add(entry);
    }
  }
  return (origin) => exact.has(origin) || patterns.some((pattern) => pattern.test(origin));
}

export function createApp(config: Config): Express {
  const app = express();
  app.disable("x-powered-by");

  const isAllowedOrigin = createOriginMatcher(config.corsAllowedOrigins);
  // Allowed origin: the response echoes it in Access-Control-Allow-Origin
  // (with Vary: Origin). Any other origin: no CORS headers, so the browser
  // blocks the response; the server does not error. Preflight OPTIONS is
  // answered by the middleware. No credentials: auth is a bearer header.
  app.use(
    cors({
      origin: (origin, callback) => {
        callback(null, origin !== undefined && isAllowedOrigin(origin));
      },
      credentials: false,
    }),
  );

  app.get("/v1/health", (_req, res) => {
    res.status(200).json({ status: "ok" });
  });

  // Spikes (S1 only, removed before merge)
  app.use("/v1/spikes", createSpikesRouter(loadSpikeConfig()));

  return app;
}
