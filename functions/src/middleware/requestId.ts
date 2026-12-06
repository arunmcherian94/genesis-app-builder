import { randomUUID } from "node:crypto";

import type { NextFunction, Request, RequestHandler, Response } from "express";

export const REQUEST_ID_HEADER = "X-Request-Id";

declare module "express-serve-static-core" {
  interface Locals {
    /** Set by requestId() before anything else runs. */
    requestId?: string;
  }
}

/**
 * Gives every request a fresh server-generated UUID, in res.locals (for logs
 * and problem bodies) and in the X-Request-Id response header. An incoming
 * X-Request-Id is ignored: it is untrusted and could be used to forge or
 * inject log entries (D34).
 */
export function requestId(): RequestHandler {
  return (_req: Request, res: Response, next: NextFunction) => {
    const id = randomUUID();
    res.locals.requestId = id;
    res.setHeader(REQUEST_ID_HEADER, id);
    next();
  };
}
