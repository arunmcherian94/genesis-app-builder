// Body size cap that also holds on Cloud Functions. The Functions Framework
// parses JSON before our app runs (it sets req.body, req._body and
// req.rawBody), so express.json() sees an already-parsed body and skips, and
// its `limit` never applies. This checks the raw bytes the runtime kept.
// Outside the runtime (supertest) there is no rawBody; express.json's own
// limit covers that case.
import type { NextFunction, Request, RequestHandler, Response } from "express";

/** An http-errors style 413, shaped like body-parser's, for the error mapper. */
function tooLarge(limit: number, length: number): Error {
  return Object.assign(new Error("request entity too large"), {
    status: 413,
    type: "entity.too.large",
    limit,
    length,
  });
}

export function runtimeBodyLimit(limitBytes: number): RequestHandler {
  return (req: Request, _res: Response, next: NextFunction) => {
    // Set by the Functions Framework; not part of Express's Request type.
    const raw: unknown = (req as { rawBody?: unknown }).rawBody;
    if (Buffer.isBuffer(raw) && raw.length > limitBytes) {
      next(tooLarge(limitBytes, raw.length));
      return;
    }
    next();
  };
}
