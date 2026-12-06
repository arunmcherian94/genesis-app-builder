// GET /v1/me: the caller's identity from the verified ID token (D34). No ID
// in the path, so there is no way to ask about another user.
import { Router, type Request, type Response } from "express";

import type { components } from "../generated/api.js";
import { requireUid } from "../middleware/auth.js";

type Me = components["schemas"]["Me"];

export function meRoutes(): Router {
  const router = Router();
  router.get("/v1/me", (_req: Request, res: Response<Me>) => {
    res.status(200).json({ uid: requireUid(res), email: res.locals.email ?? null });
  });
  return router;
}
