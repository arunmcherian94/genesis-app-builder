// POST /v1/oauth/start (bearer) and GET /v1/oauth/callback (public, reached
// by HighLevel's redirect through the Hosting rewrite). Thin: service.ts does
// the work.
import { Router, type Request, type Response } from "express";

import type { components } from "../generated/api.js";
import { requireUid } from "../middleware/auth.js";
import { handleCallback, startOAuth, type CallbackQuery, type OAuthContext } from "./service.js";

type OAuthStart = components["schemas"]["OAuthStart"];

/** The query value if it is a single string (the spec validator checks types). */
function queryString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/**
 * The browser binding cookie. `__session` is the only cookie Firebase Hosting
 * forwards to a function, so the web app stores the binding under that name.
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

  router.post("/v1/oauth/start", async (_req: Request, res: Response<OAuthStart>) => {
    const started = await startOAuth(ctx, requireUid(res), String(res.locals.requestId));
    res.status(200).json(started);
  });

  // Always a 302 to the dashboard, never a JSON problem: this is a browser
  // navigation, so an error page would strand the user (S3 P1).
  router.get("/v1/oauth/callback", async (req: Request, res: Response) => {
    const requestId = String(res.locals.requestId);
    const query: CallbackQuery = {
      code: queryString(req.query.code),
      state: queryString(req.query.state),
      error: queryString(req.query.error),
      binding: readCookie(req.headers.cookie, BINDING_COOKIE),
    };
    let params: Record<string, string>;
    try {
      const outcome = await handleCallback(ctx, query, requestId);
      params = outcome.ok ? { connected: outcome.locationId } : { connectError: outcome.kind };
    } catch (err) {
      ctx.logger.error("oauth", { requestId, step: "callback", outcome: "exchange_failed", err });
      params = { connectError: "exchange_failed" };
    }
    res.redirect(302, `${appBaseUrl}/dashboard?${new URLSearchParams(params).toString()}`);
  });

  return router;
}
