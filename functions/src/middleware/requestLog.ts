import type { NextFunction, Request, RequestHandler, Response } from "express";

import { log, type Logger } from "../lib/logger.js";

/** Logged when neither Express nor the spec validator matched a route. */
export const UNMATCHED_ROUTE = "(unmatched)";

/**
 * The route template, never the raw path (which can hold IDs, emails or
 * whatever a scanner sends): the matched Express route, else the spec route
 * the OpenAPI validator matched (set on 401/405/422 before any handler runs),
 * else UNMATCHED_ROUTE.
 */
function routeOf(req: Request): string {
  const matched: unknown = req.route?.path;
  if (matched !== undefined) return `${req.baseUrl}${String(matched)}`;
  // Set by express-openapi-validator; read loosely so this module does not
  // depend on its type augmentation.
  const specRoute: unknown = (req as { openapi?: { openApiRoute?: unknown } }).openapi?.openApiRoute;
  return typeof specRoute === "string" && specRoute !== "" ? specRoute : UNMATCHED_ROUTE;
}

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
      const fields: Record<string, unknown> = {
        method: req.method,
        route: routeOf(req),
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
