// POST /v1/projects/{projectId}/snapshots/{snapshotId}/restore (S8),
// bearer-authenticated, no body. Thin: service.ts does the work; this file
// maps its results to statuses and problems.
import { Router, type Request, type Response } from "express";

import { genericProblem, problem, sendProblem } from "../lib/problem.js";
import { requireUid } from "../middleware/auth.js";
import { restoreSnapshot, type SnapshotRestored, type SnapshotsContext } from "./service.js";

type SnapshotParams = { projectId: string; snapshotId: string };

const DETAIL = {
  // The same detail as the S4 project routes, so a missing, foreign and
  // deleted project cannot be told apart.
  projectNotFound: "No project with this ID.",
  snapshotNotFound: "No snapshot with this ID.",
  inProgress: "A generation is running in this project; restore when it finishes.",
  unknownFormat: "This snapshot is stored in a format that cannot be restored.",
} as const;

export function snapshotsRoutes(ctx: SnapshotsContext): Router {
  const router = Router();

  router.post(
    "/v1/projects/:projectId/snapshots/:snapshotId/restore",
    async (req: Request<SnapshotParams, SnapshotRestored>, res: Response) => {
      const { projectId, snapshotId } = req.params;
      const outcome = await restoreSnapshot(ctx, requireUid(res), projectId, snapshotId, String(res.locals.requestId));
      if (outcome.ok) {
        res.status(200).json(outcome.restored);
        return;
      }
      switch (outcome.kind) {
        case "project-not-found":
          return sendProblem(res, problem(req, res, "not-found", { detail: DETAIL.projectNotFound }));
        case "snapshot-not-found":
          return sendProblem(res, problem(req, res, "not-found", { detail: DETAIL.snapshotNotFound }));
        case "generation-in-progress":
          return sendProblem(res, problem(req, res, "generation-in-progress", { detail: DETAIL.inProgress }));
        case "unknown-format":
          // Not a field problem, so no errors[] and no kind of its own: about:blank with the status.
          return sendProblem(res, genericProblem(req, res, 422, DETAIL.unknownFormat));
      }
    },
  );

  return router;
}
