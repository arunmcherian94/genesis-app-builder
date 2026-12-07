// The last two middlewares: 404 for anything no route handled, and the error
// mapper that turns every error into an RFC 9457 problem (D15c).
import * as OpenApiValidator from "express-openapi-validator";
import type { ErrorRequestHandler, Request, RequestHandler, Response } from "express";

import { log, type Logger } from "../lib/logger.js";
import { genericProblem, problem, sendProblem, type FieldError } from "../lib/problem.js";

const { BadRequest, Unauthorized, NotFound, MethodNotAllowed } = OpenApiValidator.error;

const DETAIL = {
  malformedJson: "The request body is not valid JSON.",
  unauthenticated: "A valid Firebase ID token is required in the Authorization header.",
  unauthenticatedGateway: "A valid preview pass is required in the Authorization header.",
  notFound: "No route matches this path.",
  methodNotAllowed: "This path does not support this method.",
  validationFailed: "The request does not match the API contract; see errors.",
  internal: "An unexpected error occurred. Quote the requestId when reporting it.",
} as const;

/** Shape of the errors thrown by express-openapi-validator. */
interface ValidatorErrorItem {
  path?: string;
  message?: string;
}

/** body-parser errors carry a machine-readable `type` and an HTTP status. */
function bodyParserError(err: unknown): { type: string; status: number } | undefined {
  if (typeof err !== "object" || err === null) return undefined;
  const { type, status } = err as { type?: unknown; status?: unknown };
  return typeof type === "string" && typeof status === "number" ? { type, status } : undefined;
}

/** Status of an http-errors style client error (4xx), if the error is one. */
function clientErrorStatus(err: unknown): number | undefined {
  if (typeof err !== "object" || err === null) return undefined;
  const { status } = err as { status?: unknown };
  return typeof status === "number" && status >= 400 && status < 500 ? status : undefined;
}

/**
 * "/body/name" -> "/name" (body fields, the common case, read like JSON
 * Pointers into the body). Other locations keep their prefix ("/query/x",
 * "/params/id", "/headers/x") so the client knows where the value was.
 */
export function fieldPath(path: string | undefined): string {
  if (!path || path === "/body") return "/";
  return path.startsWith("/body/") ? path.slice("/body".length) : path;
}

function fieldErrors(items: readonly ValidatorErrorItem[] | undefined): FieldError[] {
  return (items ?? []).map((item) => ({
    path: fieldPath(item.path),
    message: item.message ?? "is invalid",
  }));
}

/** Last route: nothing matched (a documented path without a mounted handler). */
export function notFound(): RequestHandler {
  return (req: Request, res: Response) => {
    sendProblem(res, problem(req, res, "not-found", { detail: DETAIL.notFound }));
  };
}

/** Last middleware: every error becomes a problem; 5xx never leak details. */
export function errorMapper(logger: Logger = log): ErrorRequestHandler {
  return (err: unknown, req, res, next) => {
    if (res.headersSent) {
      // Too late for a problem body; let Express close the connection.
      logger.error("error after headers sent", { requestId: res.locals.requestId, err });
      next(err);
      return;
    }

    if (err instanceof Unauthorized) {
      // The gateway takes a preview pass, not an ID token.
      const detail = req.path.startsWith("/v1/gateway/") ? DETAIL.unauthenticatedGateway : DETAIL.unauthenticated;
      sendProblem(res, problem(req, res, "unauthenticated", { detail }));
      return;
    }
    if (err instanceof BadRequest) {
      // The validator's 400s are schema/parameter violations: 422 (D34).
      sendProblem(
        res,
        problem(req, res, "validation-failed", {
          detail: DETAIL.validationFailed,
          errors: fieldErrors(err.errors),
        }),
      );
      return;
    }
    if (err instanceof NotFound) {
      sendProblem(res, problem(req, res, "not-found", { detail: DETAIL.notFound }));
      return;
    }
    if (err instanceof MethodNotAllowed) {
      const allow = err.headers?.Allow;
      if (allow) res.setHeader("Allow", allow);
      sendProblem(res, problem(req, res, "method-not-allowed", { detail: DETAIL.methodNotAllowed }));
      return;
    }

    const parserError = bodyParserError(err);
    if (parserError?.type === "entity.parse.failed") {
      sendProblem(res, problem(req, res, "bad-request", { detail: DETAIL.malformedJson }));
      return;
    }

    // Other client errors (413 too large, 415 unsupported media type, ...):
    // the status phrase says it all, so no message from the error is sent.
    const status = clientErrorStatus(err);
    if (status !== undefined) {
      sendProblem(res, genericProblem(req, res, status, `The request was rejected (${status}).`));
      return;
    }

    // Anything else, including response-validation failures: log it in full
    // (the logger redacts personal data), answer with a generic 500.
    logger.error("unhandled error", { requestId: res.locals.requestId, err });
    sendProblem(res, problem(req, res, "internal", { detail: DETAIL.internal }));
  };
}
