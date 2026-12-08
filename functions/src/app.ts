// The Express app behind the `api` Cloud Function. Built by a factory so
// tests can run it with supertest, without the Functions runtime.
import { fileURLToPath } from "node:url";

import cors from "cors";
import express, { Router, type Express, type Request, type Response } from "express";

import type { Config } from "./config.js";
import { CircuitBreaker } from "./highlevel/breaker.js";
import { filesRoutes } from "./files/routes.js";
import type { FilesDeps } from "./files/service.js";
import { gatewayRoutes } from "./gateway/routes.js";
import type { GatewayDeps } from "./gateway/service.js";
import type { components } from "./generated/api.js";
import { generationRoutes } from "./generation/routes.js";
import type { GenerationDeps } from "./generation/service.js";
import { log, type Logger } from "./lib/logger.js";
import { meRoutes } from "./me/routes.js";
import type { VerifyIdToken } from "./middleware/auth.js";
import { runtimeBodyLimit } from "./middleware/bodyLimit.js";
import { errorMapper, notFound } from "./middleware/errors.js";
import { REQUEST_ID_HEADER, requestId } from "./middleware/requestId.js";
import { requestLog } from "./middleware/requestLog.js";
import { openApiValidation } from "./middleware/validation.js";
import { callbackErrorRedirect, oauthRoutes } from "./oauth/routes.js";
import type { OAuthDeps } from "./oauth/service.js";
import { projectsRoutes } from "./projects/routes.js";
import type { ProjectsDeps } from "./projects/service.js";
import { snapshotsRoutes } from "./snapshots/routes.js";
import type { SnapshotsDeps } from "./snapshots/service.js";

type Health = components["schemas"]["Health"];

/**
 * functions/openapi.yaml, resolved from this module: `src/app.ts` in tests and
 * `lib/app.js` when deployed both sit one level below it.
 */
export const DEFAULT_SPEC_PATH = fileURLToPath(new URL("../openapi.yaml", import.meta.url));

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

export interface AppDeps {
  /** Checks a Firebase ID token (a mock in tests). */
  verifyIdToken: VerifyIdToken;
  /** OpenAPI document to validate against; defaults to functions/openapi.yaml. */
  specPath?: string;
  logger?: Logger;
  /** Mounts the routes; defaults to the real API. Tests pass their own. */
  mountRoutes?: (router: Router) => void;
  /**
   * OAuth connect (S3): Firestore repo, secrets getter, fetch, rate limiter. index.ts
   * always passes it; tests that don't exercise OAuth may leave it out, and
   * then the /v1/oauth routes are not mounted (404).
   */
  oauth?: OAuthDeps;
  /**
   * Projects (S4): Firestore repo and clock. Optional like `oauth`, so tests
   * that don't exercise projects need no Firestore; when absent, the
   * /v1/projects routes are not mounted (404).
   */
  projects?: ProjectsDeps;
  /**
   * Preview passes and the HighLevel gateway (S5). Optional like `projects`;
   * when absent, their routes are not mounted (404) and every preview pass
   * is refused (401).
   */
  gateway?: GatewayDeps;
  /**
   * Generation (S6): run repo, model client, rate limiter, HighLevel access
   * for the calendar names. Optional like `gateway`; when absent, the
   * generations route is not mounted (404).
   */
  generation?: GenerationDeps;
  /**
   * Hand saves of project files (S7): Firestore repo. Optional like
   * `projects`; when absent, the files route is not mounted (404).
   */
  files?: FilesDeps;
  /**
   * Snapshot restores (S8): Firestore repo. Optional like `files`; when
   * absent, the restore route is not mounted (404).
   */
  snapshots?: SnapshotsDeps;
}

/** The real API routes; each must be declared in openapi.yaml. */
export function mountApiRoutes(router: Router, config: Config, deps: AppDeps, logger: Logger): void {
  router.get("/v1/health", (_req: Request, res: Response<Health>) => {
    res.status(200).json({ status: "ok" });
  });
  router.use(meRoutes());
  if (deps.oauth !== undefined) {
    router.use(
      oauthRoutes(
        { config: config.highLevel, deps: deps.oauth, logger, startRateLimit: config.oauthStartRateLimit },
        config.appBaseUrl,
      ),
    );
  }
  if (deps.projects !== undefined) {
    router.use(projectsRoutes({ deps: deps.projects, listLimit: config.projectsListLimit, logger }));
  }
  if (deps.files !== undefined) {
    const { maxFileBytes, maxProjectBytes } = config.generation;
    router.use(filesRoutes({ deps: deps.files, limits: { maxFileBytes, maxProjectBytes }, logger }));
  }
  if (deps.snapshots !== undefined) {
    // The same gateway-call timeout the S6 save bakes into src/lib/highlevel.ts.
    const requestTimeoutMs = config.generation.previewRequestTimeoutMs;
    router.use(snapshotsRoutes({ deps: deps.snapshots, requestTimeoutMs, logger }));
  }
  // One breaker per app, i.e. per function instance (S5 spec note b),
  // shared by the gateway and generation's calendar-names lookup.
  const breaker =
    deps.gateway?.breaker ??
    deps.generation?.breaker ??
    new CircuitBreaker({
      failureThreshold: config.gateway.breakerFailureThreshold,
      cooldownSeconds: config.gateway.breakerCooldownSeconds,
    });
  if (deps.gateway !== undefined) {
    router.use(gatewayRoutes({ deps: deps.gateway, breaker, config, logger }));
  }
  if (deps.generation !== undefined) {
    router.use(generationRoutes({ deps: deps.generation, breaker, config, logger }));
  }
}

/**
 * Middleware order matters: request id first (everything after logs it),
 * the request log next (so it sees every outcome), CORS before anything can
 * reject (so browsers can read error bodies), then body parsing, the spec
 * check with auth, the routes, 404, and the error mapper last.
 */
export function createApp(config: Config, deps: AppDeps): Express {
  const logger = deps.logger ?? log;
  const app = express();
  app.disable("x-powered-by");

  app.use(requestId());
  app.use(requestLog(logger));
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
      // Lets browser code read the request id of a failed call, and the
      // back-off headers: the generated app runs cross-origin (Sandpack) and
      // must read Retry-After and the RateLimit-* headers to slow down.
      exposedHeaders: [REQUEST_ID_HEADER, "Retry-After", "RateLimit-Limit", "RateLimit-Remaining", "RateLimit-Reset"],
    }),
  );

  // The runtime parses JSON before Express, so the first check is the one
  // that applies when deployed; express.json's limit covers tests.
  app.use(runtimeBodyLimit(config.jsonBodyLimitBytes));
  app.use(express.json({ limit: config.jsonBodyLimitBytes }));
  app.use(
    openApiValidation({
      specPath: deps.specPath ?? DEFAULT_SPEC_PATH,
      verifyIdToken: deps.verifyIdToken,
      previewPass: deps.gateway && { secret: deps.gateway.passSecret, now: deps.gateway.now },
    }),
  );

  const router = Router();
  if (deps.mountRoutes) deps.mountRoutes(router);
  else mountApiRoutes(router, config, deps, logger);
  app.use(router);

  app.use(notFound());
  // The OAuth callback is a browser navigation: its errors become a redirect
  // to the dashboard, not a problem body (S3 P1). Path-checked, so every
  // other request falls through to the problem mapper.
  if (deps.oauth !== undefined) app.use(callbackErrorRedirect(config.appBaseUrl, logger));
  app.use(errorMapper(logger));
  return app;
}
