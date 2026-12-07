import express from "express";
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

describe("auth", () => {
  it("401 without token", async () => {
    const verify = fakeVerifier();
    const res = await request(makeApp({ verifyIdToken: verify })).get("/v1/me");
    expectProblem(res, 401, "unauthenticated");
    expect(res.body.instance).toBe("/v1/me");
    expect(verify).not.toHaveBeenCalled();
  });

  it("401 with invalid token", async () => {
    const verify = fakeVerifier();
    const a = makeApp({ verifyIdToken: verify });
    const expired = await request(a).get("/v1/me").set("Authorization", "Bearer expired-token");
    expectProblem(expired, 401, "unauthenticated");
    expect(verify).toHaveBeenCalledWith("expired-token");
    // Neither the token nor the verifier's message is echoed.
    expect(expired.text).not.toContain("expired-token");
    expect(expired.text).not.toContain("has expired");

    // Malformed headers never reach the verifier.
    verify.mockClear();
    for (const header of [
      "Basic dXNlcjpwYXNz",
      "Bearer",
      "Bearer ",
      `Bearer ${GOOD_TOKEN} extra`,
      GOOD_TOKEN,
    ]) {
      const res = await request(a).get("/v1/me").set("Authorization", header);
      expectProblem(res, 401, "unauthenticated");
    }
    expect(verify).not.toHaveBeenCalled();
  });

  it("protected-path variants fail closed without a token", async () => {
    // Any spelling of /v1/me that could reach the handler must pass auth
    // first. Each one is rejected (401/404/405) and the handler never runs.
    const verify = fakeVerifier();
    const handler = vi.fn((_req: express.Request, res: express.Response) => {
      res.json({ uid: "leak", email: null });
    });
    const a = makeApp({
      verifyIdToken: verify,
      mountRoutes: (router) => {
        router.get("/v1/me", handler);
      },
    });
    const variants: Array<[method: "get" | "head", path: string]> = [
      ["get", "/v1/me/"],
      ["get", "/V1/ME"],
      ["get", "/v1/Me"],
      ["head", "/v1/me"],
      ["get", "//v1/me"],
      ["get", "/v1//me"],
      ["get", "/v1/./me"],
      ["get", "/v1/x/../me"],
      ["get", "/v1/%6De"],
      ["get", "/v1/me;x"],
      ["get", "/v1/me%2F"],
      ["get", "/v1/me%00"],
      ["get", "/v1/me.json"],
      ["get", "/v1/me?x=1"],
    ];
    const seen: string[] = [];
    for (const [method, path] of variants) {
      const res = await request(a)[method](path);
      seen.push(`${method.toUpperCase()} ${path} -> ${res.status}`);
      expect([401, 404, 405], `${method} ${path}`).toContain(res.status);
    }
    expect(handler).not.toHaveBeenCalled();
    expect(verify).not.toHaveBeenCalled();
    // Recorded so a change in how a variant is rejected shows in the diff.
    expect(seen).toMatchInlineSnapshot(`
      [
        "GET /v1/me/ -> 401",
        "GET /V1/ME -> 401",
        "GET /v1/Me -> 401",
        "HEAD /v1/me -> 405",
        "GET //v1/me -> 404",
        "GET /v1//me -> 404",
        "GET /v1/./me -> 404",
        "GET /v1/x/../me -> 404",
        "GET /v1/%6De -> 404",
        "GET /v1/me;x -> 404",
        "GET /v1/me%2F -> 404",
        "GET /v1/me%00 -> 404",
        "GET /v1/me.json -> 404",
        "GET /v1/me?x=1 -> 401",
      ]
    `);
  });

  it("accepts a lower-case bearer scheme", async () => {
    const res = await request(app).get("/v1/me").set("Authorization", `bearer ${GOOD_TOKEN}`);
    expect(res.status).toBe(200);
  });

  it("401 when the verifier returns no uid", async () => {
    const verify = vi.fn(async (): Promise<VerifiedUser> => ({ uid: "" }));
    const res = await request(makeApp({ verifyIdToken: verify }))
      .get("/v1/me")
      .set("Authorization", `Bearer ${GOOD_TOKEN}`);
    expectProblem(res, 401, "unauthenticated");
  });

  it("health stays public", async () => {
    const verify = fakeVerifier();
    const res = await request(makeApp({ verifyIdToken: verify })).get("/v1/health");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: "ok" });
    expect(verify).not.toHaveBeenCalled();
  });

  it("me returns the caller", async () => {
    const res = await request(app).get("/v1/me").set("Authorization", `Bearer ${GOOD_TOKEN}`);
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toMatch(/^application\/json/);
    expect(res.body).toEqual({ uid: "user-1", email: "jane@example.com" });
  });

  it("me returns a null email when the token has none", async () => {
    const res = await request(makeApp({ verifyIdToken: fakeVerifier({ uid: "user-2" }) }))
      .get("/v1/me")
      .set("Authorization", `Bearer ${GOOD_TOKEN}`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ uid: "user-2", email: null });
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
    // The back-off headers too (the gateway's 429/503 answers).
    expect(cors.headers["access-control-expose-headers"]).toMatch(/Retry-After/i);
  });

  it("413 when the runtime-parsed body is over the limit", async () => {
    // Mimics the Functions Framework: the body is parsed before our app runs
    // (req.body, req._body, req.rawBody set), so express.json() skips.
    const runtime = (rawBytes: number) => {
      const outer = express();
      outer.use((req, _res, next) => {
        Object.assign(req, { rawBody: Buffer.alloc(rawBytes, 0x20), body: {}, _body: true });
        next();
      });
      outer.use(makeApp({}, { JSON_BODY_LIMIT_BYTES: "1024", GENERATION_MAX_FILE_BYTES: "512" }));
      return outer;
    };

    const over = await request(runtime(1025)).post("/v1/me").set("Content-Type", "application/json");
    expect(over.status).toBe(413);
    expect(over.headers["content-type"]).toMatch(/^application\/problem\+json/);
    expect(over.body).toMatchObject({ type: "about:blank", status: 413 });
    expect(over.body.requestId).toBe(over.headers["x-request-id"]);

    // At the limit the request goes on to the spec check (405 for POST /v1/me).
    const atLimit = await request(runtime(1024)).post("/v1/me").set("Content-Type", "application/json");
    expect(atLimit.status).toBe(405);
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

describe("request log", () => {
  it("one log line per request, no body", async () => {
    const logger = fakeLogger();
    const a = makeApp({ logger });
    const res = await request(a)
      .get("/v1/me")
      .set("Authorization", `Bearer ${GOOD_TOKEN}`)
      .set("Cookie", "session=abc");
    expect(res.status).toBe(200);
    await vi.waitFor(() => expect(logger.info).toHaveBeenCalledTimes(1));

    expect(logger.warn).not.toHaveBeenCalled();
    expect(logger.error).not.toHaveBeenCalled();
    const [message, fields] = logger.info.mock.calls[0] as [string, Record<string, unknown>];
    expect(message).toBe("request");
    expect(fields).toEqual({
      requestId: res.headers["x-request-id"],
      method: "GET",
      route: "/v1/me",
      status: 200,
      latencyMs: expect.any(Number),
      uid: "user-1",
    });
    const line = JSON.stringify(fields);
    for (const secret of [GOOD_TOKEN, "jane@example.com", "session=abc"]) {
      expect(line).not.toContain(secret);
    }

    // A rejected request also logs exactly one line, at warn, with no uid.
    const denied = await request(a).get("/v1/me");
    await vi.waitFor(() => expect(logger.warn).toHaveBeenCalledTimes(1));
    const deniedFields = logger.warn.mock.calls[0]?.[1];
    expect(deniedFields).toMatchObject({
      requestId: denied.headers["x-request-id"],
      route: "/v1/me",
      status: 401,
    });
    expect(deniedFields).not.toHaveProperty("uid");
    expect(logger.info).toHaveBeenCalledTimes(1);
  });
});
