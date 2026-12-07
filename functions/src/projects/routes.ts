// /v1/projects (S4), all bearer-authenticated. Thin: service.ts does the
// work; this file maps its results to statuses and problems.
import { Router, type Request, type Response } from "express";

import type { components } from "../generated/api.js";
import { problem, sendProblem } from "../lib/problem.js";
import { requireUid } from "../middleware/auth.js";
import {
  createProject,
  deleteProject,
  getProject,
  listProjects,
  updateProject,
  type Project,
  type ProjectCreate,
  type ProjectsContext,
  type ProjectUpdate,
} from "./service.js";

type ProjectList = components["schemas"]["ProjectList"];
type ProjectParams = { projectId: string };

const DETAIL = {
  // One detail for missing, foreign and deleted projects, so nobody can
  // probe for other users' project IDs (S4 AC4).
  notFound: "No project with this ID.",
  locationNotConnected: "The sub-account is not one of your connected sub-accounts; see errors.",
} as const;

const LOCATION_ERROR = {
  path: "/locationId",
  message: "must be one of your connected sub-accounts",
} as const;

function sendNotFound(req: Request, res: Response): void {
  sendProblem(res, problem(req, res, "not-found", { detail: DETAIL.notFound }));
}

export function projectsRoutes(ctx: ProjectsContext): Router {
  const router = Router();

  router.post("/v1/projects", async (req: Request<Record<string, string>, Project, ProjectCreate>, res: Response) => {
    const outcome = await createProject(ctx, requireUid(res), req.body, String(res.locals.requestId));
    if (!outcome.ok) {
      // Same shape as the validator's 422s: the field is named in errors[].
      sendProblem(
        res,
        problem(req, res, "validation-failed", { detail: DETAIL.locationNotConnected, errors: [LOCATION_ERROR] }),
      );
      return;
    }
    // Relative to the request URL (<base>/v1/projects), so it stays right when the API
    // is served under a prefix such as the deployed function's /api.
    res.status(201).location(`projects/${outcome.project.id}`).json(outcome.project);
  });

  router.get("/v1/projects", async (_req: Request, res: Response<ProjectList>) => {
    res.status(200).json({ items: await listProjects(ctx, requireUid(res)) });
  });

  router.get("/v1/projects/:projectId", async (req: Request<ProjectParams>, res: Response) => {
    const project = await getProject(ctx, requireUid(res), req.params.projectId);
    if (project === null) sendNotFound(req, res);
    else res.status(200).json(project);
  });

  router.patch(
    "/v1/projects/:projectId",
    async (req: Request<ProjectParams, Project, ProjectUpdate>, res: Response) => {
      const project = await updateProject(
        ctx,
        requireUid(res),
        req.params.projectId,
        req.body,
        String(res.locals.requestId),
      );
      if (project === null) sendNotFound(req, res);
      else res.status(200).json(project);
    },
  );

  router.delete("/v1/projects/:projectId", async (req: Request<ProjectParams>, res: Response) => {
    const deleted = await deleteProject(ctx, requireUid(res), req.params.projectId, String(res.locals.requestId));
    if (!deleted) sendNotFound(req, res);
    else res.status(204).end();
  });

  return router;
}
