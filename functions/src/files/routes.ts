// PUT /v1/projects/{projectId}/files (S7), bearer-authenticated. Thin:
// service.ts does the work; this file maps its results to statuses and problems.
import { Router, type Request, type Response } from "express";

import { problem, sendProblem } from "../lib/problem.js";
import { requireUid } from "../middleware/auth.js";
import { saveFile, type FileSave, type FileSaved, type FilesContext } from "./service.js";

type ProjectParams = { projectId: string };

const DETAIL = {
  // The same detail as the S4 project routes, so a missing, foreign and
  // deleted project cannot be told apart.
  projectNotFound: "No project with this ID.",
  fileNotFound: "No file at this path.",
  inProgress: "A generation is running in this project; save when it finishes.",
  invalid: "The file cannot be saved; see errors.",
} as const;

export function filesRoutes(ctx: FilesContext): Router {
  const router = Router();

  router.put(
    "/v1/projects/:projectId/files",
    async (req: Request<ProjectParams, FileSaved, FileSave>, res: Response) => {
      const outcome = await saveFile(ctx, requireUid(res), req.params.projectId, req.body, String(res.locals.requestId));
      if (outcome.ok) {
        res.status(200).json(outcome.file);
        return;
      }
      switch (outcome.kind) {
        case "invalid":
          // Same shape as the validator's 422s: the field is named in errors[].
          return sendProblem(res, problem(req, res, "validation-failed", { detail: DETAIL.invalid, errors: outcome.errors }));
        case "project-not-found":
          return sendProblem(res, problem(req, res, "not-found", { detail: DETAIL.projectNotFound }));
        case "file-not-found":
          return sendProblem(res, problem(req, res, "not-found", { detail: DETAIL.fileNotFound }));
        case "generation-in-progress":
          return sendProblem(res, problem(req, res, "generation-in-progress", { detail: DETAIL.inProgress }));
      }
    },
  );

  return router;
}
