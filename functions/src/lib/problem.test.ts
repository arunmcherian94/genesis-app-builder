// problem(): RFC 9457 bodies built from a kind (D15c).
import type { Request, Response } from "express";
import { describe, expect, it } from "vitest";

import { PROBLEM_TYPE_BASE, problem } from "./problem.js";

const req = { originalUrl: "/v1/gateway/contacts/search?q=ada@example.com", url: "" } as Request;
const res = { locals: { requestId: "req-1" } } as unknown as Response;

describe("problem", () => {
  it("uses the kind's status and title", () => {
    expect(problem(req, res, "hl-upstream-error", { detail: "d" })).toEqual({
      type: `${PROBLEM_TYPE_BASE}hl-upstream-error`,
      title: "HighLevel error",
      status: 502,
      detail: "d",
      instance: "/v1/gateway/contacts/search",
      requestId: "req-1",
    });
  });

  it("lets the input override the status and keeps the kind", () => {
    const body = problem(req, res, "hl-upstream-error", { detail: "breaker open", status: 503 });
    expect(body).toMatchObject({ type: `${PROBLEM_TYPE_BASE}hl-upstream-error`, title: "HighLevel error", status: 503 });
  });

  it("adds errors only when there are some", () => {
    expect(problem(req, res, "validation-failed", { detail: "d", errors: [] })).not.toHaveProperty("errors");
    expect(
      problem(req, res, "validation-failed", { detail: "d", errors: [{ path: "/x", message: "bad" }] }).errors,
    ).toEqual([{ path: "/x", message: "bad" }]);
  });

  it.each([
    ["prompt-rejected", 422],
    ["generation-in-progress", 409],
    ["spend-cap-reached", 503],
    ["budget-exceeded", 422],
    ["llm-unavailable", 503],
  ] as const)("knows the generation kind %s with status %i", (kind, status) => {
    const body = problem(req, res, kind, { detail: "d" });
    expect(body).toMatchObject({ type: `${PROBLEM_TYPE_BASE}${kind}`, status });
    expect(body.title.length).toBeGreaterThan(0);
  });
});
