import type { NextFunction, Request, RequestHandler, Response } from "express";

import { log, type Logger } from "../lib/logger.js";

/**
 * Writes exactly one "request" line per request when the response finishes
 * (or the connection closes first). Severity: info for <400, warn for 4xx,
 * error for >=500. Never logs headers, bodies or query strings.
 */
export function requestLog(logger: Logger = log): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    const start = process.hrtime.bigint();
    let done = false;

    const write = (): void => {
      if (done) return;
      done = true;
      const matched: unknown = req.route?.path;
      const route = matched !== undefined ? `${req.baseUrl}${String(matched)}` : req.path;
      const fields: Record<string, unknown> = {
        method: req.method,
        route,
        status: res.statusCode,
        latencyMs: Number((process.hrtime.bigint() - start) / 1_000_000n),
      };
      const requestId: unknown = res.locals.requestId;
      const uid: unknown = res.locals.uid;
      if (requestId !== undefined) fields.requestId = requestId;
      if (uid !== undefined) fields.uid = uid;

      if (res.statusCode >= 500) logger.error("request", fields);
      else if (res.statusCode >= 400) logger.warn("request", fields);
      else logger.info("request", fields);
    };

    res.on("finish", write);
    res.on("close", write);
    next();
  };
}
