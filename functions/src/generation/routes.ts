// POST /v1/projects/{projectId}/generations (Firebase login). Thin: the
// checks before the stream come back from prepareGeneration and become
// problem responses here; after that the response is a server-sent event
// stream fed by runGeneration. The response validator only wraps res.json,
// so it never touches the stream (generation.test.ts checks this).
import { Router, type Request, type Response } from "express";

import type { components } from "../generated/api.js";
import { problem, sendProblem } from "../lib/problem.js";
import { openSse } from "../lib/sse.js";
import { sendRateLimited } from "../lib/tokenBucket.js";
import { requireUid } from "../middleware/auth.js";
import { prepareGeneration, runGeneration, type GenerationContext, type PrepareOutcome } from "./service.js";

type GenerationCreate = components["schemas"]["GenerationCreate"];
type ProjectParams = { projectId: string };

const DETAIL = {
  // Same detail as S4's project routes, so this path can't probe for other users' project IDs.
  notFound: "No project with this ID.",
  inProgress: "A generation is already running for your account; wait for it to finish, then try again.",
  spendCap: "Genesis has reached its daily spend limit for all users; generation resumes at 00:00 UTC.",
} as const;

/** The problem for each refusal before the stream (spec small call a). */
function sendRefusal(req: Request, res: Response, outcome: Exclude<PrepareOutcome, { ok: true }>): void {
  switch (outcome.kind) {
    case "prompt_rejected":
      return sendProblem(res, problem(req, res, "prompt-rejected", { detail: outcome.detail }));
    case "not_found":
      return sendProblem(res, problem(req, res, "not-found", { detail: DETAIL.notFound }));
    case "not_connected":
      return sendProblem(
        res,
        problem(req, res, "hl-not-connected", {
          detail: `The sub-account "${outcome.subAccount}" is not connected; connect it again from the dashboard.`,
        }),
      );
    case "reconnect_required":
      return sendProblem(
        res,
        problem(req, res, "hl-reconnect-required", {
          detail: `The sub-account "${outcome.subAccount}" needs reconnecting; connect it again from the dashboard.`,
        }),
      );
    case "rate_limited":
    case "daily_limit":
      return sendRateLimited(req, res, outcome.decision);
    case "in_progress":
      return sendProblem(res, problem(req, res, "generation-in-progress", { detail: DETAIL.inProgress }));
    case "spend_cap":
      res.setHeader("Retry-After", String(outcome.retryAfterSeconds));
      return sendProblem(res, problem(req, res, "spend-cap-reached", { detail: DETAIL.spendCap }));
  }
}

export function generationRoutes(ctx: GenerationContext): Router {
  const router = Router();

  router.post("/v1/projects/:projectId/generations", async (req: Request<ProjectParams>, res: Response) => {
    const outcome = await prepareGeneration(ctx, {
      uid: requireUid(res),
      projectId: req.params.projectId,
      // Shape checked by the request validator (GenerationCreate).
      prompt: (req.body as GenerationCreate).prompt,
      requestId: String(res.locals.requestId),
    });
    if (!outcome.ok) {
      sendRefusal(req, res, outcome);
      return;
    }
    const sse = openSse(res, { heartbeatMs: ctx.config.generation.heartbeatMs });
    try {
      await runGeneration(
        ctx,
        outcome.run,
        (event, data) => sse.send(event, data),
        (kind, detail) => problem(req, res, kind, { detail }),
      );
    } finally {
      sse.end();
    }
  });

  return router;
}
