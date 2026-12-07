// Runs the real middleware chain against a small test-only spec (D34).
import { fileURLToPath } from "node:url";

import request from "supertest";
import { describe, expect, it, vi } from "vitest";

import { createApp } from "../app.js";
import { loadConfig } from "../config.js";
import { GENERIC_PROBLEM_TYPE, PROBLEM_TYPE_BASE } from "../lib/problem.js";
import type { VerifiedUser } from "./auth.js";
import { fieldPath } from "./errors.js";
import { loadApiSpec } from "./validation.js";

const SPEC_PATH = fileURLToPath(new URL("./__fixtures__/validation.openapi.yaml", import.meta.url));
const AUTH = "Bearer good-token";

function makeApp(env: Record<string, string> = {}) {
  const verifyIdToken = vi.fn(async (token: string): Promise<VerifiedUser> => {
    if (token === "good-token") return { uid: "user-1" };
    throw new Error("invalid token");
  });
  const handler = vi.fn();
  const app = createApp(loadConfig(env), {
    verifyIdToken,
    specPath: SPEC_PATH,
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    mountRoutes: (router) => {
      router.post("/v1/things", (req, res) => {
        handler(req.body);
        res.status(201).json({ name: (req.body as { name: string }).name });
      });
    },
  });
  return { app, verifyIdToken, handler };
}

function expectProblem(res: request.Response, status: number, type: string): void {
  expect(res.status).toBe(status);
  expect(res.headers["content-type"]).toMatch(/^application\/problem\+json/);
  expect(res.body).toMatchObject({ type, status, instance: "/v1/things" });
  expect(res.body.requestId).toBe(res.headers["x-request-id"]);
}

function post(app: ReturnType<typeof makeApp>["app"], body: string, auth: string | null = AUTH) {
  const req = request(app).post("/v1/things").set("Content-Type", "application/json");
  if (auth !== null) req.set("Authorization", auth);
  return req.send(body);
}

describe("request validation", () => {
  it("accepts a valid body", async () => {
    const { app, handler } = makeApp();
    const res = await post(app, JSON.stringify({ name: "a", count: 2 }));
    expect(res.status).toBe(201);
    expect(res.body).toEqual({ name: "a" });
    expect(handler).toHaveBeenCalledWith({ name: "a", count: 2 });
  });

  it("400 malformed JSON", async () => {
    const { app, handler } = makeApp();
    for (const body of ['{"name": "a"', "{name: 'a'}", "nope"]) {
      const res = await post(app, body);
      expectProblem(res, 400, `${PROBLEM_TYPE_BASE}bad-request`);
      expect(res.body.errors).toBeUndefined();
      // The parser's message (which quotes the body) is not echoed.
      expect(res.body.detail).toBe("The request body is not valid JSON.");
    }
    expect(handler).not.toHaveBeenCalled();
  });

  it("422 missing field", async () => {
    const { app, handler } = makeApp();
    const res = await post(app, "{}");
    expectProblem(res, 422, `${PROBLEM_TYPE_BASE}validation-failed`);
    expect(res.body.errors).toEqual([{ path: "/name", message: expect.stringContaining("name") }]);
    expect(handler).not.toHaveBeenCalled();
  });

  it("422 lists every bad field", async () => {
    const { app } = makeApp();
    const res = await post(app, JSON.stringify({ name: 5, count: "x" }));
    expectProblem(res, 422, `${PROBLEM_TYPE_BASE}validation-failed`);
    const paths = (res.body.errors as { path: string }[]).map((e) => e.path).sort();
    expect(paths).toEqual(["/count", "/name"]);
  });

  it("422 unknown property", async () => {
    const { app, handler } = makeApp();
    const res = await post(app, JSON.stringify({ name: "a", locationId: "loc-1" }));
    expectProblem(res, 422, `${PROBLEM_TYPE_BASE}validation-failed`);
    expect(res.body.errors).toEqual([
      { path: "/locationId", message: expect.stringMatching(/additional properties/i) },
    ]);
    expect(handler).not.toHaveBeenCalled();
  });

  it("401 before body validation", async () => {
    const { app, verifyIdToken, handler } = makeApp();
    // No token + schema-breaking body: auth wins.
    const noToken = await post(app, JSON.stringify({ extra: true }), null);
    expectProblem(noToken, 401, `${PROBLEM_TYPE_BASE}unauthenticated`);
    expect(noToken.body.errors).toBeUndefined();

    // Invalid token + schema-breaking body: auth wins too.
    const badToken = await post(app, "{}", "Bearer forged");
    expectProblem(badToken, 401, `${PROBLEM_TYPE_BASE}unauthenticated`);
    expect(verifyIdToken).toHaveBeenCalledWith("forged");
    expect(handler).not.toHaveBeenCalled();
  });

  it("415 for a body that is not JSON uses the generic problem type", async () => {
    const { app } = makeApp();
    const res = await request(app)
      .post("/v1/things")
      .set("Authorization", AUTH)
      .set("Content-Type", "text/plain")
      .send("name=a");
    expectProblem(res, 415, GENERIC_PROBLEM_TYPE);
    expect(res.body.title).toBe("Unsupported Media Type");
  });

  it("413 for a body over the configured limit", async () => {
    const { app, handler } = makeApp({ JSON_BODY_LIMIT_BYTES: "32", GENERATION_MAX_FILE_BYTES: "16" });
    const res = await post(app, JSON.stringify({ name: "x".repeat(64) }));
    expectProblem(res, 413, GENERIC_PROBLEM_TYPE);
    expect(res.body.title).toBe("Payload Too Large");
    expect(handler).not.toHaveBeenCalled();
  });
});

describe("fieldPath", () => {
  it("strips the body prefix and keeps other locations", () => {
    expect(fieldPath("/body/name")).toBe("/name");
    expect(fieldPath("/body/items/0/id")).toBe("/items/0/id");
    expect(fieldPath("/body")).toBe("/");
    expect(fieldPath("/bodyguard")).toBe("/bodyguard");
    expect(fieldPath("/query/debug")).toBe("/query/debug");
    expect(fieldPath(undefined)).toBe("/");
  });
});

describe("loadApiSpec", () => {
  it("replaces the servers so the validator sees no base path", () => {
    const spec = loadApiSpec(SPEC_PATH) as { servers?: unknown };
    expect(spec.servers).toEqual([{ url: "/" }]);
  });

  it("rejects a file that is not an OpenAPI document", () => {
    const notSpec = fileURLToPath(new URL("../../package.json", import.meta.url));
    expect(() => loadApiSpec(notSpec)).toThrow("is not an OpenAPI document");
  });
});
