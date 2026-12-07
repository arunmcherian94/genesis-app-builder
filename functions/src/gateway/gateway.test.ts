// API chain tests for the preview pass and the gateway (S5 AC3, AC4, AC5,
// AC6's mapping, AC7): supertest on the real app (spec validator, security
// handlers, error mapper) with in-memory repos, a fake token provider, the
// real bucket maths over a Map and recorded HighLevel responses. No
// Firestore, no network.
import request from "supertest";
import { describe, expect, it, vi } from "vitest";

import { createApp } from "../app.js";
import { loadConfig } from "../config.js";
import { CircuitBreaker } from "../highlevel/breaker.js";
import type { FetchFn } from "../highlevel/oauthClient.js";
import { READ_FUNCTIONS } from "../highlevel/spec/index.js";
import type { LogFields, Logger } from "../lib/logger.js";
import { decide, type BucketState, type RateLimiter } from "../lib/tokenBucket.js";
import { TokenError, type AccessGrant } from "../oauth/refresh.js";
import type { ProjectRecord, ProjectsRepo } from "../projects/repo.js";
import { issuePass, verifyPass } from "./pass.js";
import type { GatewayRepo, LocationRecord } from "./repo.js";

const NOW = 1_800_000_000_000;
const PASS_SECRET = "pass-signing-secret-for-tests-only-0123456789";
const ID_TOKENS: Record<string, string> = { "id-token-1": "user-1", "id-token-2": "user-2" };
const ACCESS_TOKEN = "hl-access-token-not-real";
const HL_BASE = "https://hl.test";
const ALL_SCOPES = ["contacts.readonly", "conversations.readonly", "conversations/message.readonly", "calendars.readonly", "calendars/events.readonly"];

// Response shapes recorded from HighLevel's API reference (fake values).
const SEARCH_PAGE = {
  contacts: [
    { id: "c1", firstName: "Ada", searchAfter: [1730700000000, "c1"] },
    { id: "c2", firstName: "Bo", searchAfter: [1730700000001, "c2"] },
  ],
  total: 5,
};
const CONTACT = { contact: { id: "c1", firstName: "Ada" } };

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });
}

/** A fetch that returns the given responses in order (the last repeats). */
function recorded(...responses: (() => Response)[]) {
  let i = 0;
  return vi.fn<FetchFn>(async () => {
    const next = responses[Math.min(i, responses.length - 1)] as () => Response;
    i += 1;
    return next();
  });
}

function project(id: string, overrides: Partial<ProjectRecord> = {}): ProjectRecord {
  return {
    id,
    name: "Contact dashboard",
    description: "",
    locationId: "loc1",
    passVersion: 1,
    latestSnapshotId: null,
    manifestFunctions: null,
    hasUnsnapshottedEdits: false,
    schemaVersion: 1,
    createdAtMs: NOW,
    updatedAtMs: NOW,
    ...overrides,
  };
}

interface StoredProject {
  ownerId: string;
  deleted: boolean;
  record: ProjectRecord;
}

function memoryLimiter(now: () => number) {
  const buckets = new Map<string, BucketState>();
  const limiter: RateLimiter = {
    async take(key, limit) {
      const { state, decision } = decide(buckets.get(key), now(), limit);
      buckets.set(key, state);
      return decision;
    },
  };
  return { limiter, buckets };
}

function captureLogger() {
  const entries: { level: string; message: string; fields: LogFields }[] = [];
  const push = (level: string) => (message: string, fields: LogFields = {}) => {
    entries.push({ level, message, fields });
  };
  const logger: Logger = { info: push("info"), warn: push("warn"), error: push("error") };
  return { logger, entries };
}

interface SetupOptions {
  fetch?: FetchFn;
  env?: Record<string, string>;
  breaker?: CircuitBreaker;
}

function setup(opts: SetupOptions = {}) {
  let now = NOW;
  const clock = () => now;
  const projects = new Map<string, StoredProject>([
    ["p1", { ownerId: "user-1", deleted: false, record: project("p1") }],
    ["pStale", { ownerId: "user-1", deleted: false, record: project("pStale", { locationId: "locStale" }) }],
    ["pGone", { ownerId: "user-1", deleted: false, record: project("pGone", { locationId: "locGone" }) }],
    ["pDel", { ownerId: "user-1", deleted: true, record: project("pDel") }],
    ["p2", { ownerId: "user-2", deleted: false, record: project("p2", { locationId: "loc2" }) }],
  ]);
  const projectsRepo: Pick<ProjectsRepo, "get"> = {
    async get(uid, id) {
      const p = projects.get(id);
      return p && p.ownerId === uid && !p.deleted ? { ...p.record } : null;
    },
  };
  const locations = new Map<string, LocationRecord>([
    ["user-1/loc1", { status: "connected", name: "Genesis Test Location" }],
    ["user-1/locStale", { status: "needs_reconnect", name: "Old Shop" }],
    ["user-2/loc2", { status: "connected", name: null }],
  ]);
  const repo: GatewayRepo = { getLocation: async (uid, loc) => locations.get(`${uid}/${loc}`) ?? null };

  const token: { grant: AccessGrant | TokenError } = { grant: { accessToken: ACCESS_TOKEN, scopes: ALL_SCOPES } };
  const getAccess = vi.fn(async () => {
    if (token.grant instanceof TokenError) throw token.grant;
    return token.grant;
  });

  const { limiter, buckets } = memoryLimiter(clock);
  const { logger, entries } = captureLogger();
  const fetch = opts.fetch ?? recorded(() => json(200, SEARCH_PAGE));
  const app = createApp(loadConfig({ HL_API_BASE_URL: HL_BASE, ...opts.env }), {
    verifyIdToken: async (t) => {
      const uid = ID_TOKENS[t];
      if (uid === undefined) throw new Error("bad token");
      return { uid };
    },
    logger,
    gateway: {
      projects: projectsRepo,
      repo,
      tokens: { getAccess },
      rateLimiter: limiter,
      passSecret: () => PASS_SECRET,
      fetch,
      now: clock,
      sleep: async () => undefined,
      ...(opts.breaker !== undefined ? { breaker: opts.breaker } : {}),
    },
  });

  const issue = (projectId: string, idToken = "id-token-1") =>
    request(app).post(`/v1/projects/${projectId}/preview-pass`).set("Authorization", `Bearer ${idToken}`);

  async function pass(projectId = "p1"): Promise<string> {
    const res = await issue(projectId);
    expect(res.status).toBe(200);
    return (res.body as { pass: string }).pass;
  }

  const call = (fn: string, bearer: string, body?: object) => {
    const req = request(app)
      .post(`/v1/gateway/${fn.replace(".", "/")}`)
      .set("Authorization", `Bearer ${bearer}`);
    return body === undefined ? req : req.send(body);
  };

  const gatewayLines = () => entries.filter((e) => e.message === "gateway" && e.fields.step !== "pass");

  return {
    app,
    projects,
    locations,
    token,
    getAccess,
    buckets,
    entries,
    fetch,
    issue,
    pass,
    call,
    gatewayLines,
    tick: (ms: number) => (now += ms),
  };
}

function expectProblem(res: request.Response, status: number, kind?: string) {
  expect(res.status).toBe(status);
  expect(res.headers["content-type"]).toMatch(/^application\/problem\+json/);
  expect(res.body).toMatchObject({ status, requestId: expect.any(String) });
  if (kind !== undefined) expect(res.body.type).toBe(`https://genesis-app-builder-989e5.web.app/problems/${kind}`);
}

function errorPaths(res: request.Response): string[] {
  return (res.body.errors as { path: string }[]).map((e) => e.path);
}

/** The JSON body HighLevel was sent on the nth call. */
function sentBody(fetch: FetchFn, n = 0): Record<string, unknown> {
  const init = vi.mocked(fetch).mock.calls[n]?.[1];
  return JSON.parse(String(init?.body)) as Record<string, unknown>;
}

describe("POST /v1/projects/{projectId}/preview-pass", () => {
  it("issues a pass to the owner", async () => {
    const s = setup();
    const res = await s.issue("p1");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      pass: expect.any(String),
      expiresAt: new Date(NOW + 3600 * 1000).toISOString(),
      locationId: "loc1",
      functions: [...READ_FUNCTIONS],
    });
    expect(res.body.functions).toHaveLength(6);

    const claims = await verifyPass(PASS_SECRET, res.body.pass as string, NOW);
    expect(claims).toMatchObject({ sub: "user-1", pid: "p1", loc: "loc1", pv: 1, fns: [...READ_FUNCTIONS] });

    const line = s.entries.find((e) => e.message === "gateway");
    expect(line?.fields).toMatchObject({
      outcome: "pass_issued",
      passId: claims?.jti,
      uid: "user-1",
      projectId: "p1",
      locationId: "loc1",
      requestId: expect.any(String),
    });
    expect(JSON.stringify(s.entries)).not.toContain(res.body.pass);
  });

  it("pass lists only the manifest's functions", async () => {
    const s = setup();
    const stored = s.projects.get("p1");
    if (stored === undefined) throw new Error("fixture missing");
    // An unknown or non-read name in a stored manifest never reaches the pass.
    stored.record.manifestFunctions = ["contacts.search", "calendars.getEvents", "contacts.nothing"];
    const res = await s.issue("p1");
    expect(res.status).toBe(200);
    expect(res.body.functions).toEqual(["calendars.getEvents", "contacts.search"]);
    const claims = await verifyPass(PASS_SECRET, res.body.pass as string, NOW);
    expect(claims?.fns).toEqual(["calendars.getEvents", "contacts.search"]);

    // A function the code doesn't call is refused by the gateway.
    expectProblem(await s.call("contacts.get", res.body.pass as string, { contactId: "c1" }), 403, "forbidden");

    // A manifest with no HighLevel calls: a pass that allows nothing.
    stored.record.manifestFunctions = [];
    expect((await s.issue("p1")).body.functions).toEqual([]);
  });

  it("pass for a needs-reconnect sub-account is 409", async () => {
    const s = setup();
    const stale = await s.issue("pStale");
    expectProblem(stale, 409, "hl-not-connected");
    expect(stale.body.detail).toContain("Old Shop");

    // Never connected (or disconnected): named by its ID.
    const gone = await s.issue("pGone");
    expectProblem(gone, 409, "hl-not-connected");
    expect(gone.body.detail).toContain("locGone");
  });

  it("pass for another user's project is 404", async () => {
    const s = setup();
    for (const id of ["p2", "pDel", "nope"]) {
      const res = await s.issue(id);
      expectProblem(res, 404, "not-found");
      expect(res.body.detail).toBe("No project with this ID.");
    }
  });

  it("needs a Firebase ID token", async () => {
    const s = setup();
    const p = await s.pass();
    expectProblem(await s.issue("p1", p), 401, "unauthenticated");
    expectProblem(await request(s.app).post("/v1/projects/p1/preview-pass"), 401, "unauthenticated");
  });
});

describe("POST /v1/gateway/{resource}/{operation}: the pass", () => {
  it("old pass version is 401", async () => {
    const s = setup();
    const p = await s.pass();
    s.projects.get("p1")!.record.passVersion = 2;
    const res = await s.call("contacts.search", p, {});
    expectProblem(res, 401, "unauthenticated");
    expect(res.body.detail).toBe("Preview pass is no longer valid; refresh the preview.");
    expect(s.fetch).not.toHaveBeenCalled();
  });

  it("a pass for a project deleted since is 401", async () => {
    const s = setup();
    const p = await s.pass();
    s.projects.get("p1")!.deleted = true;
    expectProblem(await s.call("contacts.search", p, {}), 401, "unauthenticated");
  });

  it("Firebase ID token instead of a pass is 401", async () => {
    const s = setup();
    const withIdToken = await s.call("contacts.search", "id-token-1", {});
    expectProblem(withIdToken, 401, "unauthenticated");
    expect(withIdToken.body.detail).toBe("A valid preview pass is required in the Authorization header.");
    expectProblem(await request(s.app).post("/v1/gateway/contacts/search").send({}), 401, "unauthenticated");
    expect(s.fetch).not.toHaveBeenCalled();
  });

  it("a tampered or expired pass is 401", async () => {
    const s = setup();
    const p = await s.pass();
    const [header, payload, signature] = p.split(".");
    const forged = Buffer.from(
      JSON.stringify({ ...JSON.parse(Buffer.from(payload!, "base64url").toString()), pid: "p2" }),
    ).toString("base64url");
    expectProblem(await s.call("contacts.search", `${header}.${forged}.${signature}`, {}), 401);

    s.tick(3600 * 1000);
    expectProblem(await s.call("contacts.search", p, {}), 401);
    expect(s.fetch).not.toHaveBeenCalled();
  });

  it("a pass signed with another secret is 401", async () => {
    const s = setup();
    const { token } = await issuePass(
      "another-secret-that-is-long-enough-000000",
      { uid: "user-1", projectId: "p1", locationId: "loc1", functions: READ_FUNCTIONS, passVersion: 1 },
      NOW,
      3600,
    );
    expectProblem(await s.call("contacts.search", token, {}), 401);
  });

  it("a too-short signing secret is a 500, not a 401", async () => {
    const s = setup();
    const p = await s.pass();
    const app = createApp(loadConfig(), {
      verifyIdToken: async () => ({ uid: "user-1" }),
      logger: captureLogger().logger,
      gateway: {
        projects: { get: async () => null },
        repo: { getLocation: async () => null },
        tokens: { getAccess: async () => ({ accessToken: "x", scopes: [] }) },
        rateLimiter: memoryLimiter(() => NOW).limiter,
        passSecret: () => "short",
        now: () => NOW,
      },
    });
    const res = await request(app).post("/v1/gateway/contacts/search").set("Authorization", `Bearer ${p}`).send({});
    expectProblem(res, 500, "internal");
  });
});

describe("POST /v1/gateway/{resource}/{operation}: checks", () => {
  it("function not in the pass is 403", async () => {
    const s = setup();
    const { token } = await issuePass(
      PASS_SECRET,
      { uid: "user-1", projectId: "p1", locationId: "loc1", functions: ["contacts.get", "contacts.nothing"], passVersion: 1 },
      NOW,
      3600,
    );
    const res = await s.call("contacts.search", token, {});
    expectProblem(res, 403, "forbidden");
    expect(res.body.detail).toContain("contacts.search");
    // An unknown function outside the pass is 403 too: nothing reveals what exists.
    expectProblem(await s.call("contacts.delete", token, {}), 403, "forbidden");
    // Allowed by the pass but not in the spec files: 404.
    expectProblem(await s.call("contacts.nothing", token, {}), 404, "not-found");
    expect(s.fetch).not.toHaveBeenCalled();
    expect(s.getAccess).not.toHaveBeenCalled();
  });

  it("bad params are 422", async () => {
    const s = setup();
    const p = await s.pass();
    const res = await s.call("contacts.search", p, { pageLimit: 0, extra: 1 });
    expectProblem(res, 422, "validation-failed");
    expect(errorPaths(res).sort()).toEqual(["/extra", "/pageLimit"]);

    const missing = await s.call("contacts.get", p, {});
    expectProblem(missing, 422, "validation-failed");
    expect(errorPaths(missing)).toEqual(["/contactId"]);
    expect(s.fetch).not.toHaveBeenCalled();
  });

  it("locationId in params is 422", async () => {
    const s = setup();
    const p = await s.pass();
    const res = await s.call("contacts.search", p, { locationId: "x" });
    expectProblem(res, 422, "validation-failed");
    expect(errorPaths(res)).toEqual(["/locationId"]);
    expect(s.fetch).not.toHaveBeenCalled();
  });

  it("a cursor from another operation is 422", async () => {
    const s = setup();
    const p = await s.pass();
    const res = await s.call("contacts.search", p, { cursor: Buffer.from('{"p":"none","v":1}').toString("base64url") });
    expectProblem(res, 422, "validation-failed");
    expect(errorPaths(res)).toEqual(["/cursor"]);
  });

  it("missing scope is 409", async () => {
    const s = setup();
    s.token.grant = { accessToken: ACCESS_TOKEN, scopes: ["calendars.readonly"] };
    const p = await s.pass();
    const res = await s.call("contacts.search", p, {});
    expectProblem(res, 409, "hl-reconnect-required");
    expect(res.body.detail).toContain("contacts.readonly");
    expect(s.fetch).not.toHaveBeenCalled();
    expect(s.buckets.size).toBe(0);
  });

  it("maps token errors", async () => {
    const s = setup();
    const p = await s.pass();
    s.token.grant = new TokenError("not_connected", "x");
    expectProblem(await s.call("contacts.search", p, {}), 409, "hl-not-connected");
    s.token.grant = new TokenError("reconnect_required", "x");
    expectProblem(await s.call("contacts.search", p, {}), 409, "hl-reconnect-required");
    for (const kind of ["busy", "upstream"] as const) {
      s.token.grant = new TokenError(kind, "x");
      const res = await s.call("contacts.search", p, {});
      expectProblem(res, 503, "hl-upstream-error");
      // HL_READ_RETRY_MAX_DELAY_MS (2000) in seconds.
      expect(res.headers["retry-after"]).toBe("2");
    }
    s.token.grant = new TokenError("misconfigured", "x");
    expectProblem(await s.call("contacts.search", p, {}), 500, "internal");
    expect(s.gatewayLines().at(-1)).toMatchObject({ level: "error", fields: { outcome: "misconfigured" } });
    expect(s.fetch).not.toHaveBeenCalled();
  });

  it("over the limit is 429 with Retry-After", async () => {
    const s = setup({ env: { GATEWAY_RATE_LIMIT_BURST: "2", GATEWAY_RATE_LIMIT_PER_MINUTE: "6" } });
    const p = await s.pass();
    expect((await s.call("contacts.search", p, {})).status).toBe(200);
    expect((await s.call("contacts.search", p, {})).status).toBe(200);

    const res = await s.call("contacts.search", p, {});
    expectProblem(res, 429, "rate-limited");
    // One token per 10 s, bucket of 2, empty.
    expect(res.headers["retry-after"]).toBe("10");
    expect(res.headers["ratelimit-limit"]).toBe("2");
    expect(res.headers["ratelimit-remaining"]).toBe("0");
    expect(res.headers["ratelimit-reset"]).toBe("20");
    expect(s.fetch).toHaveBeenCalledTimes(2);
    expect([...s.buckets.keys()]).toEqual(["gw_p1"]);
  });
});

describe("POST /v1/gateway/{resource}/{operation}: HighLevel", () => {
  it("contacts.search returns items", async () => {
    const s = setup();
    const p = await s.pass();
    const res = await s.call("contacts.search", p, { query: "ada" });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ items: SEARCH_PAGE.contacts, nextCursor: null });

    const [url, init] = vi.mocked(s.fetch).mock.calls[0]!;
    expect(url).toBe(`${HL_BASE}/contacts/search`);
    expect((init?.headers as Record<string, string>).Authorization).toBe(`Bearer ${ACCESS_TOKEN}`);
    // The sub-account comes from the pass.
    expect(sentBody(s.fetch)).toMatchObject({ locationId: "loc1", query: "ada" });
    expect(s.getAccess).toHaveBeenCalledWith("user-1", "loc1", expect.any(String));
  });

  it("works without a body", async () => {
    const s = setup();
    const p = await s.pass();
    const res = await s.call("contacts.search", p);
    expect(res.status).toBe(200);
  });

  it("list is normalised with nextCursor", async () => {
    const s = setup();
    const p = await s.pass();
    const first = await s.call("contacts.search", p, { pageLimit: 2 });
    expect(first.status).toBe(200);
    expect(first.body.items).toHaveLength(2);
    expect(first.body.nextCursor).toEqual(expect.any(String));

    const second = await s.call("contacts.search", p, { pageLimit: 2, cursor: first.body.nextCursor });
    expect(second.status).toBe(200);
    expect(sentBody(s.fetch, 1)).toMatchObject({ searchAfter: [1730700000001, "c2"], pageLimit: 2 });
  });

  it("a get returns the item", async () => {
    const s = setup({ fetch: recorded(() => json(200, CONTACT)) });
    const p = await s.pass();
    const res = await s.call("contacts.get", p, { contactId: "c1" });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ item: CONTACT.contact });
  });

  it("open breaker is 503 with Retry-After", async () => {
    const breaker = new CircuitBreaker({ failureThreshold: 1, cooldownSeconds: 30, now: () => NOW });
    const s = setup({ fetch: recorded(() => json(500, { message: "boom" })), breaker });
    const p = await s.pass();
    // 500 on every attempt: retried, then 502, and the breaker opens.
    expectProblem(await s.call("contacts.search", p, {}), 502, "hl-upstream-error");
    expect(s.fetch).toHaveBeenCalledTimes(3);

    const res = await s.call("contacts.search", p, {});
    expectProblem(res, 503, "hl-upstream-error");
    expect(res.headers["retry-after"]).toBe("30");
    expect(s.fetch).toHaveBeenCalledTimes(3);
    expect(s.gatewayLines().at(-1)?.fields).toMatchObject({ outcome: "breaker_open", attempts: 0 });
  });

  it("HighLevel 401 is 409 reconnect", async () => {
    const s = setup({ fetch: recorded(() => json(401, { message: "Invalid JWT" })) });
    const p = await s.pass();
    const res = await s.call("contacts.search", p, {});
    expectProblem(res, 409, "hl-reconnect-required");
    expect(JSON.stringify(res.body)).not.toContain("Invalid JWT");
    // 4xx is never retried.
    expect(s.fetch).toHaveBeenCalledTimes(1);
  });

  it("HighLevel 403 is 404", async () => {
    const s = setup({ fetch: recorded(() => json(403, { message: "Forbidden for this location" })) });
    const res = await s.call("contacts.search", await s.pass(), {});
    expectProblem(res, 404, "not-found");
    expect(res.body.detail).toBe("HighLevel has no such record for this sub-account.");
    expect(JSON.stringify(res.body)).not.toContain("Forbidden for this location");
    expect(s.fetch).toHaveBeenCalledTimes(1);
    expect(s.gatewayLines().at(-1)?.fields).toMatchObject({ outcome: "hl_not_found", hlStatus: 403 });
  });

  it("maps HighLevel's other errors", async () => {
    const cases: [Response, number, string][] = [
      [json(401, {}), 409, "hl-reconnect-required"],
      [json(404, {}), 404, "not-found"],
      [json(400, { message: "contact ada@example.com" }), 422, "validation-failed"],
      [json(422, {}), 422, "validation-failed"],
      [json(418, {}), 502, "hl-upstream-error"],
      [json(200, { unexpected: true }), 502, "hl-upstream-error"],
    ];
    for (const [response, status, kind] of cases) {
      const s = setup({ fetch: recorded(() => response) });
      const res = await s.call("contacts.search", await s.pass(), {});
      expectProblem(res, status, kind);
      expect(JSON.stringify(res.body)).not.toContain("ada@example.com");
    }

    const offline = setup({ fetch: vi.fn<FetchFn>().mockRejectedValue(new TypeError("fetch failed")) });
    expectProblem(await offline.call("contacts.search", await offline.pass(), {}), 502, "hl-upstream-error");
  });

  it("HighLevel 429 after retries is 503 with its Retry-After", async () => {
    const s = setup({ fetch: recorded(() => json(429, {}, { "Retry-After": "1" })) });
    const res = await s.call("contacts.search", await s.pass(), {});
    expectProblem(res, 503, "hl-upstream-error");
    expect(res.headers["retry-after"]).toBe("1");
    expect(s.fetch).toHaveBeenCalledTimes(3);

    const noHeader = setup({ fetch: recorded(() => json(429, {})) });
    const res2 = await noHeader.call("contacts.search", await noHeader.pass(), {});
    expectProblem(res2, 503, "hl-upstream-error");
    expect(res2.headers["retry-after"]).toBe("2");
  });
});

describe("audit", () => {
  it("audit line has no personal data or token", async () => {
    const s = setup();
    const p = await s.pass();
    const res = await s.call("contacts.search", p, { query: "ada.lovelace@example.com" });
    expect(res.status).toBe(200);
    const phone = await s.call("contacts.search", p, { query: "+1 415 555 0100" });
    expect(phone.status).toBe(200);
    const name = await s.call("contacts.search", p, { query: "Jane Doe", pageLimit: 5 });
    expect(name.status).toBe(200);

    const lines = s.gatewayLines();
    expect(lines).toHaveLength(3);
    // Free text is logged as its length; other params stay (redacted).
    expect(lines[2]?.fields).toMatchObject({ params: { queryLength: 8, pageLimit: 5 } });
    const claims = await verifyPass(PASS_SECRET, p, NOW);
    expect(lines[0]).toMatchObject({
      level: "info",
      fields: {
        requestId: res.headers["x-request-id"],
        passId: claims?.jti,
        uid: "user-1",
        projectId: "p1",
        locationId: "loc1",
        function: "contacts.search",
        outcome: "ok",
        hlStatus: 200,
        attempts: 1,
        durationMs: expect.any(Number),
        params: { queryLength: "ada.lovelace@example.com".length },
      },
    });

    const logged = JSON.stringify(s.entries);
    expect(logged).not.toContain(ACCESS_TOKEN);
    expect(logged).not.toContain(p);
    expect(logged).not.toContain("ada.lovelace@example.com");
    expect(logged).not.toContain("415 555 0100");
    expect(logged).not.toContain("Jane Doe");
    // No response body either.
    expect(logged).not.toContain("Ada");
  });

  it("writes exactly one line per call, failures included", async () => {
    const s = setup({ env: { GATEWAY_RATE_LIMIT_BURST: "1" } });
    const p = await s.pass();
    await s.call("contacts.search", p, { bad: true });
    await s.call("contacts.search", p, {});
    await s.call("contacts.search", p, {});
    s.projects.get("p1")!.record.passVersion = 9;
    await s.call("contacts.search", p, {});

    const outcomes = s.gatewayLines().map((l) => l.fields.outcome);
    expect(outcomes).toEqual(["invalid_params", "ok", "rate_limited", "stale_pass"]);
    expect(s.gatewayLines()[0]?.fields).toMatchObject({ errors: ["/bad"] });
    expect(s.gatewayLines()[0]?.fields).not.toHaveProperty("params");
  });
});
