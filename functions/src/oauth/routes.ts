// POST /v1/oauth/start (bearer) and GET /v1/oauth/callback (public, reached
// by HighLevel's redirect through the Hosting rewrite). Thin: service.ts does
// the work.
import { Router, type ErrorRequestHandler, type Request, type Response } from "express";

import type { components } from "../generated/api.js";
import type { Logger } from "../lib/logger.js";
import { oauthStartUserKey, sendRateLimited } from "../lib/tokenBucket.js";
import { requireUid } from "../middleware/auth.js";
import { handleCallback, startOAuth, type CallbackQuery, type OAuthContext } from "./service.js";

type OAuthStart = components["schemas"]["OAuthStart"];

export const CALLBACK_PATH = "/v1/oauth/callback";

/** The query value if it is a single string (the spec validator checks types). */
function queryString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/**
 * The browser binding cookie (a copy of the state). `__session` is the only
 * cookie Firebase Hosting forwards to a function, so the web app stores it
 * under that name.
 */
export const BINDING_COOKIE = "__session";

/** Value of one cookie from a Cookie header (no dependency for one lookup). */
export function readCookie(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1 || part.slice(0, eq).trim() !== name) continue;
    const raw = part.slice(eq + 1).trim();
    try {
      return decodeURIComponent(raw);
    } catch {
      return raw;
    }
  }
  return undefined;
}

export function oauthRoutes(ctx: OAuthContext, appBaseUrl: string): Router {
  const router = Router();

  // One token per start from the caller's bucket, before any state is written. Rate-limit
  // headers go on the 429 only (as documented in openapi.yaml).
  router.post("/v1/oauth/start", async (req: Request, res: Response<OAuthStart>) => {
    const uid = requireUid(res);
    const requestId = String(res.locals.requestId);
    const decision = await ctx.deps.rateLimiter.take(oauthStartUserKey(uid), ctx.startRateLimit);
    if (!decision.allowed) {
      ctx.logger.warn("oauth", {
        requestId,
        step: "start",
        outcome: "rate_limited",
        uid,
        retryAfterSeconds: decision.retryAfterSeconds,
      });
      sendRateLimited(req, res, decision);
      return;
    }
    const started = await startOAuth(ctx, uid, requestId);
    res.status(200).json(started);
  });

  // Always a 302 to the dashboard, never a JSON problem: this is a browser
  // navigation, so an error page would strand the user (S3 P1).
  router.get(CALLBACK_PATH, async (req: Request, res: Response) => {
    const requestId = String(res.locals.requestId);
    const query: CallbackQuery = {
      code: queryString(req.query.code),
      state: queryString(req.query.state),
      error: queryString(req.query.error),
      cookie: readCookie(req.headers.cookie, BINDING_COOKIE),
    };
    let params: Record<string, string>;
    try {
      const outcome = await handleCallback(ctx, query, requestId);
      params = outcome.ok ? { connected: outcome.locationId } : { connectError: outcome.kind };
    } catch (err) {
      ctx.logger.error("oauth", { requestId, step: "callback", outcome: "exchange_failed", err });
      params = { connectError: "exchange_failed" };
    }
    // The state is spent (or the user cancelled), so the binding cookie has done its job. Not on
    // browser_mismatch: that cookie belongs to this browser's own flow, which may still finish.
    if (params.connectError !== "browser_mismatch") clearBindingCookie(res);
    res.redirect(302, dashboardUrl(appBaseUrl, params));
  });

  return router;
}

function clearBindingCookie(res: Response): void {
  res.clearCookie(BINDING_COOKIE, { path: CALLBACK_PATH, secure: true, sameSite: "lax" });
}

function dashboardUrl(appBaseUrl: string, params: Record<string, string>): string {
  return `${appBaseUrl}/dashboard?${new URLSearchParams(params).toString()}`;
}

/**
 * Error middleware, mounted in app.ts just before the problem mapper: any
 * error raised for `GET /v1/oauth/callback` before its handler redirects
 * (the spec validator rejecting the query, a middleware throwing) still ends
 * as a 302 to the dashboard with `connectError=invalid_state`, so the browser
 * never lands on a JSON problem. Every other request passes through untouched.
 */
export function callbackErrorRedirect(appBaseUrl: string, logger: Logger): ErrorRequestHandler {
  return (err: unknown, req, res, next) => {
    if (req.method !== "GET" || req.path !== CALLBACK_PATH || res.headersSent) {
      next(err);
      return;
    }
    // Only the error's class and status: its message may quote the query (code, state).
    const status = (err as { status?: unknown } | null)?.status;
    logger.warn("oauth", {
      requestId: res.locals.requestId,
      step: "callback",
      outcome: "invalid_state",
      reason: "rejected_before_handler",
      errorName: err instanceof Error ? err.name : typeof err,
      ...(typeof status === "number" ? { errorStatus: status } : {}),
    });
    res.redirect(302, dashboardUrl(appBaseUrl, { connectError: "invalid_state" }));
  };
}
