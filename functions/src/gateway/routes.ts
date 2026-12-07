// POST /v1/projects/{projectId}/preview-pass (Firebase login) and
// POST /v1/gateway/{resource}/{operation} (preview pass). Thin: service.ts
// does the work; this file maps its outcomes to statuses and problems.
import { Router, type Request, type Response } from "express";

import { problem, sendProblem, type Problem } from "../lib/problem.js";
import { sendRateLimited } from "../lib/tokenBucket.js";
import { requireUid } from "../middleware/auth.js";
import {
  callGateway,
  issuePreviewPass,
  type GatewayContext,
  type GatewayFailure,
  type GatewayResult,
  type PreviewPass,
} from "./service.js";

type ProjectParams = { projectId: string };
type GatewayParams = { resource: string; operation: string };

const DETAIL = {
  // Same detail as S4's project routes, so a pass request can't probe for
  // other users' project IDs either.
  notFound: "No project with this ID.",
  stalePass: "Preview pass is no longer valid; refresh the preview.",
  unknownFunction: "No such HighLevel function.",
  invalidParams: "The params do not match this function; see errors.",
  notConnected: "The project's sub-account is not connected; connect it again from the dashboard.",
  reconnect: "The project's sub-account needs reconnecting; connect it again from the dashboard.",
  tokenUnavailable: "HighLevel access for this sub-account is temporarily unavailable; try again shortly.",
  internal: "An unexpected error occurred. Quote the requestId when reporting it.",
  breakerOpen: "HighLevel is failing for this sub-account; calls are paused briefly.",
  hlUnauthorized: "HighLevel refused this sub-account's access; connect it again from the dashboard.",
  hlNotFound: "HighLevel has no such record for this sub-account.",
  hlRejected: "HighLevel rejected the params of this call.",
  hlRateLimited: "HighLevel is rate-limiting this sub-account; try again later.",
  hlError: "HighLevel did not answer as expected; try again.",
} as const;

/** Sends a 503 `hl-upstream-error` with Retry-After. */
function sendUnavailable(req: Request, res: Response, detail: string, retryAfterSeconds: number): void {
  res.setHeader("Retry-After", String(retryAfterSeconds));
  sendProblem(res, problem(req, res, "hl-upstream-error", { status: 503, detail }));
}

/** The problem for each gateway failure (the mapping table of S5 AC4, AC6). */
function sendFailure(req: Request, res: Response, failure: GatewayFailure): void {
  const send = (body: Problem) => sendProblem(res, body);
  switch (failure.kind) {
    case "stale_pass":
      return send(problem(req, res, "unauthenticated", { detail: DETAIL.stalePass }));
    case "forbidden":
      return send(problem(req, res, "forbidden", { detail: `This preview pass does not allow ${failure.fn}.` }));
    case "unknown_function":
      return send(problem(req, res, "not-found", { detail: DETAIL.unknownFunction }));
    case "invalid_params":
      return send(problem(req, res, "validation-failed", { detail: DETAIL.invalidParams, errors: failure.errors }));
    case "not_connected":
      return send(problem(req, res, "hl-not-connected", { detail: DETAIL.notConnected }));
    case "reconnect_required":
      return send(problem(req, res, "hl-reconnect-required", { detail: DETAIL.reconnect }));
    case "missing_scope":
      return send(
        problem(req, res, "hl-reconnect-required", {
          detail: `The sub-account's connection lacks the ${failure.scope} scope; connect it again to grant it.`,
        }),
      );
    case "token_unavailable":
      return sendUnavailable(req, res, DETAIL.tokenUnavailable, failure.retryAfterSeconds);
    case "misconfigured":
      return send(problem(req, res, "internal", { detail: DETAIL.internal }));
    case "rate_limited":
      return sendRateLimited(req, res, failure.decision);
    case "breaker_open":
      return sendUnavailable(req, res, DETAIL.breakerOpen, failure.retryAfterSeconds);
    case "hl_unauthorized":
      return send(problem(req, res, "hl-reconnect-required", { detail: DETAIL.hlUnauthorized }));
    case "hl_not_found":
      return send(problem(req, res, "not-found", { detail: DETAIL.hlNotFound }));
    case "hl_rejected":
      return send(problem(req, res, "validation-failed", { detail: DETAIL.hlRejected }));
    case "hl_rate_limited":
      return sendUnavailable(req, res, DETAIL.hlRateLimited, failure.retryAfterSeconds);
    case "hl_error":
      return send(problem(req, res, "hl-upstream-error", { detail: DETAIL.hlError }));
  }
}

/** The verified pass; only on paths secured by `previewPass` (a missing one is a wiring bug → 500). */
function requirePass(res: Response) {
  const pass = res.locals.pass;
  if (pass === undefined) throw new Error("requirePass called without a verified preview pass");
  return pass;
}

export function gatewayRoutes(ctx: GatewayContext): Router {
  const router = Router();

  router.post("/v1/projects/:projectId/preview-pass", async (req: Request<ProjectParams>, res: Response) => {
    const outcome = await issuePreviewPass(ctx, requireUid(res), req.params.projectId, String(res.locals.requestId));
    if (outcome.ok) {
      (res as Response<PreviewPass>).status(200).json(outcome.pass);
      return;
    }
    if (outcome.kind === "not_found") {
      sendProblem(res, problem(req, res, "not-found", { detail: DETAIL.notFound }));
      return;
    }
    sendProblem(
      res,
      problem(req, res, "hl-not-connected", {
        detail: `The sub-account "${outcome.subAccount}" is not connected; connect it again from the dashboard.`,
      }),
    );
  });

  router.post("/v1/gateway/:resource/:operation", async (req: Request<GatewayParams>, res: Response) => {
    const outcome = await callGateway(ctx, {
      pass: requirePass(res),
      resource: req.params.resource,
      operation: req.params.operation,
      body: req.body as unknown,
      requestId: String(res.locals.requestId),
    });
    if (outcome.ok) (res as Response<GatewayResult>).status(200).json(outcome.data);
    else sendFailure(req, res, outcome.failure);
  });

  return router;
}
