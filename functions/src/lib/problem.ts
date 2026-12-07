// RFC 9457 Problem Details: the one error format of the API (D15c, D34).
import { STATUS_CODES } from "node:http";

import type { Request, Response } from "express";

import type { components } from "../generated/api.js";

export type Problem = components["schemas"]["Problem"];
export type FieldError = components["schemas"]["FieldError"];

export const PROBLEM_CONTENT_TYPE = "application/problem+json";

/** Identifier URIs on our own domain; nothing is served there (D34). */
export const PROBLEM_TYPE_BASE = "https://genesis-app-builder-989e5.web.app/problems/";

/**
 * RFC 9457 4.2.1: "about:blank" means "nothing beyond the HTTP status". Used
 * for 4xx statuses with no kind of their own (e.g. 413, 415), so a new status
 * never needs a new kind just to be reported.
 */
export const GENERIC_PROBLEM_TYPE = "about:blank";

const KINDS = {
  "bad-request": { status: 400, title: "Bad request" },
  unauthenticated: { status: 401, title: "Unauthenticated" },
  forbidden: { status: 403, title: "Forbidden" },
  "not-found": { status: 404, title: "Not found" },
  "method-not-allowed": { status: 405, title: "Method not allowed" },
  "validation-failed": { status: 422, title: "Validation failed" },
  "rate-limited": { status: 429, title: "Too many requests" },
  "hl-not-connected": { status: 409, title: "Sub-account not connected" },
  "hl-reconnect-required": { status: 409, title: "Sub-account needs reconnecting" },
  "hl-upstream-error": { status: 502, title: "HighLevel error" },
  "prompt-rejected": { status: 422, title: "Prompt rejected" },
  "generation-in-progress": { status: 409, title: "Generation already running" },
  "spend-cap-reached": { status: 503, title: "Daily spend cap reached" },
  "budget-exceeded": { status: 422, title: "Generation budget exceeded" },
  "llm-unavailable": { status: 503, title: "Model unavailable" },
  internal: { status: 500, title: "Internal server error" },
} as const;

export type ProblemKind = keyof typeof KINDS;

export interface ProblemInput {
  detail: string;
  errors?: FieldError[];
  /** Overrides the kind's status (for example 503 for `hl-upstream-error` when the breaker is open). */
  status?: number;
}

/** The request path without the query string (which may hold personal data). */
function instanceOf(req: Request): string {
  const url = req.originalUrl || req.url;
  const queryStart = url.indexOf("?");
  return queryStart === -1 ? url : url.slice(0, queryStart);
}

function requestIdOf(res: Response): string {
  // Set first thing by the requestId middleware; "" only if it was skipped.
  return res.locals.requestId ?? "";
}

/** A problem of one of our kinds. */
export function problem(req: Request, res: Response, kind: ProblemKind, input: ProblemInput): Problem {
  const { title } = KINDS[kind];
  const status = input.status ?? KINDS[kind].status;
  return {
    type: `${PROBLEM_TYPE_BASE}${kind}`,
    title,
    status,
    detail: input.detail,
    instance: instanceOf(req),
    requestId: requestIdOf(res),
    ...(input.errors && input.errors.length > 0 ? { errors: input.errors } : {}),
  };
}

/** A problem for a status with no kind of its own (type "about:blank"). */
export function genericProblem(req: Request, res: Response, status: number, detail: string): Problem {
  return {
    type: GENERIC_PROBLEM_TYPE,
    // RFC 9457: with about:blank the title should be the status phrase.
    title: STATUS_CODES[status] ?? "Error",
    status,
    detail,
    instance: instanceOf(req),
    requestId: requestIdOf(res),
  };
}

/**
 * Sends a problem. Serialised by hand instead of res.json() so the response
 * validator (which wraps res.json) does not check it against each operation's
 * documented error statuses: an undocumented 422 on a path would otherwise be
 * turned into a 500.
 */
export function sendProblem(res: Response, body: Problem): void {
  res.status(body.status).type(PROBLEM_CONTENT_TYPE).send(JSON.stringify(body));
}
