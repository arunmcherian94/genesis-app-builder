import request from "supertest";
import { describe, expect, it, vi } from "vitest";

import { createApp, createOriginMatcher, type AppDeps } from "./app.js";
import { DEFAULTS, loadConfig } from "./config.js";
import type { Logger } from "./lib/logger.js";
import { PROBLEM_TYPE_BASE } from "./lib/problem.js";
import type { VerifiedUser } from "./middleware/auth.js";

const HOSTING = "https://genesis-app-builder-989e5.web.app";
const SANDPACK = "https://2-19-8-sandpack.codesandbox.io";

const GOOD_TOKEN = "good-token";
const USER: VerifiedUser = { uid: "user-1", email: "jane@example.com" };
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** Accepts GOOD_TOKEN only and rejects anything else, like the real verifier. */
function fakeVerifier(user: VerifiedUser = USER) {
  return vi.fn(async (token: string): Promise<VerifiedUser> => {
    if (token === GOOD_TOKEN) return user;
    throw new Error(`Firebase ID token has expired: ${token}`);
  });
}

function fakeLogger() {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn() } satisfies Logger;
}

function makeApp(deps: Partial<AppDeps> = {}, env: Record<string, string> = {}) {
  return createApp(loadConfig(env), {
    verifyIdToken: fakeVerifier(),
    logger: fakeLogger(),
    ...deps,
  });
}

/** Checks the RFC 9457 envelope and that requestId matches the header. */
function expectProblem(res: request.Response, status: number, kind: string): void {
  expect(res.status).toBe(status);
  expect(res.headers["content-type"]).toMatch(/^application\/problem\+json/);
  expect(res.body).toMatchObject({
    type: `${PROBLEM_TYPE_BASE}${kind}`,
    title: expect.any(String),
    status,
    detail: expect.any(String),
    instance: expect.any(String),
  });
  expect(res.body.requestId).toMatch(UUID_RE);
  expect(res.body.requestId).toBe(res.headers["x-request-id"]);
}

const app = makeApp();

describe("createOriginMatcher", () => {
  const matches = createOriginMatcher(DEFAULTS.corsAllowedOrigins);

  it("matches exact origins", () => {
    expect(matches(HOSTING)).toBe(true);
    expect(matches("https://genesis-app-builder-989e5.firebaseapp.com")).toBe(true);
    expect(matches("http://localhost:5173")).toBe(true);
    expect(matches("http://localhost:5000")).toBe(true);
    expect(matches("http://127.0.0.1:5000")).toBe(true);
  });

  it("matches the Sandpack pattern with one label fragment", () => {
    expect(matches(SANDPACK)).toBe(true);
    expect(matches("https://abc-sandpack.codesandbox.io")).toBe(true);
  });

  it("does not let * cross a dot or match nothing", () => {
    expect(matches("https://x.y-sandpack.codesandbox.io")).toBe(false);
    expect(matches("https://-sandpack.codesandbox.io")).toBe(false);
    expect(matches("https://evil.codesandbox.io")).toBe(false);
    expect(matches("https://codesandbox.io")).toBe(false);
  });

  it("anchors patterns and exact entries at both ends", () => {
    expect(matches("https://2-19-8-sandpack.codesandbox.io.evil.com")).toBe(false);
    expect(matches("http://2-19-8-sandpack.codesandbox.io")).toBe(false);
    expect(matches(`${HOSTING}.evil.com`)).toBe(false);
    expect(matches(`${HOSTING}:8443`)).toBe(false);
    expect(matches("http://localhost:5174")).toBe(false);
  });

  it("treats dots in patterns literally", () => {
    expect(matches("https://2-19-8-sandpackXcodesandbox.io")).toBe(false);
    expect(createOriginMatcher(["https://a.b"])("https://aXb")).toBe(false);
  });

  it("rejects uppercase in the wildcard part", () => {
    expect(matches("https://ABC-sandpack.codesandbox.io")).toBe(false);
  });
});

describe("api", () => {
  it("GET /v1/health returns ok", async () => {
    const res = await request(app).get("/v1/health");
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toMatch(/^application\/json/);
    expect(res.text).toBe('{"status":"ok"}');
  });

  it("CORS allows listed origins", async () => {
    for (const origin of [HOSTING, "http://localhost:5173", SANDPACK]) {
      const res = await request(app).get("/v1/health").set("Origin", origin);
      expect(res.status).toBe(200);
      expect(res.headers["access-control-allow-origin"]).toBe(origin);
      expect(res.headers["vary"]).toMatch(/Origin/);
      expect(res.headers["access-control-allow-credentials"]).toBeUndefined();
    }

    // Preflight from the Sandpack bundler, with a bearer header.
    const preflight = await request(app)
      .options("/v1/health")
      .set("Origin", SANDPACK)
      .set("Access-Control-Request-Method", "GET")
      .set("Access-Control-Request-Headers", "authorization");
    expect(preflight.status).toBe(204);
    expect(preflight.headers["access-control-allow-origin"]).toBe(SANDPACK);
    expect(preflight.headers["access-control-allow-methods"]).toMatch(/GET/);
    expect(preflight.headers["access-control-allow-headers"]).toMatch(/authorization/i);
  });

  it("CORS rejects unlisted origin", async () => {
    for (const origin of [
      "https://evil.example",
      "https://evil.codesandbox.io",
      "https://x.y-sandpack.codesandbox.io",
    ]) {
      // The request still succeeds server-side; without the header the
      // browser refuses to hand the response to the page.
      const res = await request(app).get("/v1/health").set("Origin", origin);
      expect(res.status).toBe(200);
      expect(res.headers["access-control-allow-origin"]).toBeUndefined();

      const preflight = await request(app)
        .options("/v1/health")
        .set("Origin", origin)
        .set("Access-Control-Request-Method", "GET");
      expect(preflight.headers["access-control-allow-origin"]).toBeUndefined();
    }
  });

  it("CORS follows a configured allow-list instead of the defaults", async () => {
    const custom = makeApp({}, { CORS_ALLOWED_ORIGINS: "https://only.example" });
    const allowed = await request(custom).get("/v1/health").set("Origin", "https://only.example");
    expect(allowed.headers["access-control-allow-origin"]).toBe("https://only.example");
    const denied = await request(custom).get("/v1/health").set("Origin", HOSTING);
    expect(denied.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("sends no CORS header when there is no Origin", async () => {
    const res = await request(app).get("/v1/health");
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("CORS errors still carry CORS headers so the browser can read them", async () => {
    const res = await request(app).get("/v1/me").set("Origin", HOSTING);
    expect(res.status).toBe(401);
    expect(res.headers["access-control-allow-origin"]).toBe(HOSTING);
  });
});


describe("routing and errors", () => {
  it("404 unknown route", async () => {
    for (const path of ["/v1/nope", "/", "/api/v1/me", "/v2/health"]) {
      const res = await request(app).get(path);
      expectProblem(res, 404, "not-found");
    }
    // The query string (which may hold personal data) is not echoed.
    const withQuery = await request(app).get("/v1/nope?email=jane@example.com");
    expect(withQuery.body.instance).toBe("/v1/nope");
  });

  it("405 wrong method", async () => {
    const res = await request(app).post("/v1/me").set("Authorization", `Bearer ${GOOD_TOKEN}`);
    expectProblem(res, 405, "method-not-allowed");
    expect(res.headers["allow"]).toBe("GET");

    const health = await request(app).delete("/v1/health");
    expectProblem(health, 405, "method-not-allowed");
  });

  it("422 for an unknown query parameter, even where 422 is undocumented", async () => {
    // /v1/health documents no 422; the problem must not turn into a 500.
    const res = await request(app).get("/v1/health?debug=1");
    expectProblem(res, 422, "validation-failed");
    expect(res.body.errors).toEqual([{ path: "/query/debug", message: expect.any(String) }]);
  });

  it("request id on every response", async () => {
    const responses = [
      await request(app).get("/v1/health").set("X-Request-Id", "attacker-chosen"),
      await request(app).get("/v1/me").set("Authorization", `Bearer ${GOOD_TOKEN}`),
      await request(app).get("/v1/me").set("X-Request-Id", "attacker-chosen"),
      await request(app).get("/v1/nope"),
      await request(app)
        .options("/v1/health")
        .set("Origin", HOSTING)
        .set("Access-Control-Request-Method", "GET"),
    ];
    const ids = new Set<string>();
    for (const res of responses) {
      const id = res.headers["x-request-id"];
      expect(id).toMatch(UUID_RE);
      ids.add(id);
    }
    expect(ids.size).toBe(responses.length);
    expect(responses[2]?.body.requestId).toBe(responses[2]?.headers["x-request-id"]);

    // Exposed to browser code through CORS.
    const cors = await request(app).get("/v1/health").set("Origin", HOSTING);
    expect(cors.headers["access-control-expose-headers"]).toMatch(/X-Request-Id/i);
  });

  it("500 hides internals", async () => {
    const logger = fakeLogger();
    const a = makeApp({
      logger,
      mountRoutes: (router) => {
        router.get("/v1/me", () => {
          throw new Error("db password hunter2 in /srv/secret.ts");
        });
      },
    });
    const res = await request(a).get("/v1/me").set("Authorization", `Bearer ${GOOD_TOKEN}`);
    expectProblem(res, 500, "internal");
    expect(res.text).not.toContain("hunter2");
    expect(res.text).not.toContain("secret.ts");
    expect(res.body.stack).toBeUndefined();
    expect(logger.error).toHaveBeenCalledWith(
      "unhandled error",
      expect.objectContaining({ requestId: res.body.requestId, err: expect.any(Error) }),
    );
  });

  it("500 when a response breaks the spec", async () => {
    const logger = fakeLogger();
    const a = makeApp({
      logger,
      mountRoutes: (router) => {
        router.get("/v1/me", (_req, res) => {
          res.json({ uid: "user-1", email: null, internalNote: "leak" });
        });
      },
    });
    const res = await request(a).get("/v1/me").set("Authorization", `Bearer ${GOOD_TOKEN}`);
    expectProblem(res, 500, "internal");
    expect(res.text).not.toContain("leak");
    expect(logger.error).toHaveBeenCalledWith("unhandled error", expect.anything());
  });
});
