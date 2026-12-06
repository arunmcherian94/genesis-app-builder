// API chain tests for the OAuth connect flow: supertest on the real app with
// a mock ID-token verifier, fake secrets, recorded HighLevel responses and an
// in-memory repo (no emulator, no live calls).
import request from "supertest";
import { describe, expect, it, vi } from "vitest";

import { createApp } from "../app.js";
import { loadConfig } from "../config.js";
import type { FetchFn } from "../highlevel/oauthClient.js";
import type { Logger } from "../lib/logger.js";
import type { ConnectionInput, OAuthRepo, SaveResult } from "./repo.js";
import type { OAuthSecrets } from "./service.js";
import { hashBinding, newNonce, signState } from "./state.js";

const ID_TOKEN = "firebase-id-token";
const UID = "user-1";
const NOW = 1_800_000_000_000;
const APP = "https://app.test";
const SECRETS: OAuthSecrets = {
  clientId: "client-id-123",
  clientSecret: "client-secret-SHOULD-NOT-LEAK",
  stateSigningSecret: "state-secret-SHOULD-NOT-LEAK-0123456789",
};
const CODE = "auth-code-SHOULD-NOT-LEAK";
const ACCESS = "access-token-SHOULD-NOT-LEAK";
const REFRESH = "refresh-token-SHOULD-NOT-LEAK";

/** HighLevel's token response for a sub-account install (recorded shape). */
const tokenBody = (over: Record<string, unknown> = {}) => ({
  access_token: ACCESS,
  token_type: "Bearer",
  expires_in: 86399,
  refresh_token: REFRESH,
  scope: "contacts.readonly calendars.readonly",
  userType: "Location",
  locationId: "loc-1",
  companyId: "co-1",
  ...over,
});

interface StoredState {
  uid: string;
  expiresAtMs: number;
  usedAtMs: number | null;
}
interface StoredConnection extends ConnectionInput {
  connectedAtMs: number;
  status: string;
}

/** In-memory repo with the same rules as the Firestore one. */
function memoryRepo() {
  const states = new Map<string, StoredState>();
  const connections = new Map<string, StoredConnection>();
  const repo: OAuthRepo = {
    async createState(nonce, uid, expiresAtMs) {
      states.set(nonce, { uid, expiresAtMs, usedAtMs: null });
    },
    async consumeState(nonce, uid, nowMs) {
      const s = states.get(nonce);
      if (!s || s.uid !== uid || s.usedAtMs !== null || s.expiresAtMs <= nowMs) return false;
      s.usedAtMs = nowMs;
      return true;
    },
    async saveConnection(input, max, nowMs): Promise<SaveResult> {
      const key = `${input.uid}_${input.locationId}`;
      const mine = [...connections.values()].filter((c) => c.uid === input.uid);
      const previous = connections.get(key);
      if (!previous && mine.length >= max) return "limit_reached";
      connections.set(key, {
        ...input,
        status: "connected",
        connectedAtMs: previous?.connectedAtMs ?? nowMs,
      });
      return "saved";
    },
  };
  return { repo, states, connections };
}

/** Routes the token endpoint and the location lookup to canned responses. */
function hlFetch(token: { status: number; body: unknown }, name = "Genesis Test Location") {
  return vi.fn<FetchFn>(async (input) => {
    const url = String(input);
    if (url.endsWith("/oauth/token")) {
      return new Response(JSON.stringify(token.body), { status: token.status });
    }
    return new Response(JSON.stringify({ location: { name } }), { status: 200 });
  });
}

function captureLogger() {
  const lines: string[] = [];
  const push = (level: string) => (message: string, fields?: Record<string, unknown>) => {
    lines.push(`${level} ${message} ${JSON.stringify(fields ?? {})}`);
  };
  const logger: Logger = { info: push("info"), warn: push("warn"), error: push("error") };
  return { logger, lines };
}

function setup(opts: { fetch?: FetchFn; env?: Record<string, string> } = {}) {
  const mem = memoryRepo();
  const { logger, lines } = captureLogger();
  const fetch = opts.fetch ?? hlFetch({ status: 200, body: tokenBody() });
  const app = createApp(loadConfig({ APP_BASE_URL: APP, ...opts.env }), {
    verifyIdToken: async (token) => {
      if (token === ID_TOKEN) return { uid: UID };
      throw new Error("bad token");
    },
    logger,
    oauth: { repo: mem.repo, secrets: () => SECRETS, fetch, now: () => NOW },
  });
  return { app, fetch, lines, ...mem };
}

/** A fixed browser binding for hand-signed states in tests. */
const BINDING = "test-browser-binding";
const BH = hashBinding(BINDING);

async function start(app: ReturnType<typeof setup>["app"]) {
  const res = await request(app).post("/v1/oauth/start").set("Authorization", `Bearer ${ID_TOKEN}`);
  expect(res.status).toBe(200);
  const url = new URL(res.body.authorizeUrl as string);
  return { url, state: url.searchParams.get("state") ?? "", binding: res.body.browserBinding as string };
}

/** Calls back like HighLevel's redirect; `binding` goes in the `__session` cookie when given. */
async function callback(app: ReturnType<typeof setup>["app"], query: Record<string, string>, binding?: string) {
  const req = request(app).get(`/v1/oauth/callback?${new URLSearchParams(query).toString()}`);
  if (binding !== undefined) req.set("Cookie", `other=1; __session=${binding}`);
  const res = await req;
  expect(res.status).toBe(302);
  const location = new URL(res.headers.location as string);
  expect(`${location.origin}${location.pathname}`).toBe(`${APP}/dashboard`);
  return Object.fromEntries(location.searchParams);
}

/** Starts, then calls back from the same browser with the issued state and a code. */
async function connect(s: ReturnType<typeof setup>) {
  const { state, binding } = await start(s.app);
  return callback(s.app, { code: CODE, state }, binding);
}

const tokenCalls = (fetch: FetchFn) =>
  vi.mocked(fetch).mock.calls.filter(([u]) => String(u).endsWith("/oauth/token")).length;

describe("POST /v1/oauth/start", () => {
  it("start returns the authorize URL", async () => {
    const s = setup();
    const { url, binding } = await start(s.app);
    expect(`${url.origin}${url.pathname}`).toBe("https://marketplace.gohighlevel.com/oauth/chooselocation");
    // A fresh 32-byte binding for the browser; it is not in the URL (only its hash, inside the state).
    expect(Buffer.from(binding, "base64url")).toHaveLength(32);
    expect(url.toString()).not.toContain(binding);
    expect((await start(s.app)).binding).not.toBe(binding);
    const q = url.searchParams;
    expect(q.get("response_type")).toBe("code");
    expect(q.get("client_id")).toBe(SECRETS.clientId);
    expect(q.get("redirect_uri")).toBe("https://genesis-app-builder-989e5.web.app/v1/oauth/callback");
    expect(q.get("scope")?.split(" ")).toContain("contacts.readonly");
    expect(q.get("scope")?.split(" ")).toHaveLength(11);
    expect(q.get("state")).toMatch(/^[\w-]+\.[\w-]+$/);

    // One nonce per start recorded for this user, expiring after the configured TTL.
    expect([...s.states.values()][0]).toEqual({ uid: UID, expiresAtMs: NOW + 600_000, usedAtMs: null });
  });

  it("start needs a token", async () => {
    const s = setup();
    const res = await request(s.app).post("/v1/oauth/start");
    expect(res.status).toBe(401);
    expect(res.headers["content-type"]).toMatch(/^application\/problem\+json/);
    expect(s.states.size).toBe(0);
  });

  it("start fails closed when the signing secret is missing", async () => {
    const mem = memoryRepo();
    const app = createApp(loadConfig({}), {
      verifyIdToken: async () => ({ uid: UID }),
      logger: captureLogger().logger,
      oauth: { repo: mem.repo, secrets: () => ({ ...SECRETS, stateSigningSecret: "" }) },
    });
    const res = await request(app).post("/v1/oauth/start").set("Authorization", `Bearer ${ID_TOKEN}`);
    expect(res.status).toBe(500);
    expect(mem.states.size).toBe(0);
  });
});

describe("GET /v1/oauth/callback", () => {
  it("callback stores the connection", async () => {
    const s = setup();
    expect(await connect(s)).toEqual({ connected: "loc-1" });
    expect(s.connections.get(`${UID}_loc-1`)).toEqual({
      uid: UID,
      locationId: "loc-1",
      companyId: "co-1",
      accessToken: ACCESS,
      refreshToken: REFRESH,
      expiresAtMs: NOW + 86399 * 1000,
      scopes: ["contacts.readonly", "calendars.readonly"],
      locationName: "Genesis Test Location",
      status: "connected",
      connectedAtMs: NOW,
    });
    expect(tokenCalls(s.fetch)).toBe(1);
  });

  it("stores a null name when the lookup fails", async () => {
    const fetch = vi.fn<FetchFn>(async (input) =>
      String(input).endsWith("/oauth/token")
        ? new Response(JSON.stringify(tokenBody()), { status: 200 })
        : new Response("{}", { status: 500 }),
    );
    const s = setup({ fetch });
    expect(await connect(s)).toEqual({ connected: "loc-1" });
    expect(s.connections.get(`${UID}_loc-1`)?.locationName).toBeNull();
  });

  it("reconnect replaces tokens", async () => {
    const s = setup();
    await connect(s);
    vi.mocked(s.fetch).mockImplementation(async (input) =>
      String(input).endsWith("/oauth/token")
        ? new Response(JSON.stringify(tokenBody({ access_token: "at-2", refresh_token: "rt-2" })))
        : new Response(JSON.stringify({ location: { name: "Renamed" } })),
    );
    expect(await connect(s)).toEqual({ connected: "loc-1" });
    expect(s.connections.size).toBe(1);
    expect(s.connections.get(`${UID}_loc-1`)).toMatchObject({
      accessToken: "at-2",
      refreshToken: "rt-2",
      locationName: "Renamed",
      status: "connected",
    });
  });

  it("callback rejects forged state", async () => {
    const s = setup();
    const { state: issued, binding } = await start(s.app);
    const nonce = [...s.states.keys()][0] ?? "";
    const bh = hashBinding(binding);
    for (const state of [
      // Signed with another secret, for a real nonce.
      signState({ uid: UID, nonce, exp: NOW / 1000 + 600, bh }, "attacker-secret-0123456789abcdef0123"),
      // Our signature over a different payload.
      `${Buffer.from(JSON.stringify({ uid: "attacker", nonce, exp: 9e9, bh })).toString("base64url")}.${issued.split(".")[1]}`,
      "garbage",
    ]) {
      expect(await callback(s.app, { code: CODE, state }, binding)).toEqual({ connectError: "invalid_state" });
    }
    expect(await callback(s.app, { code: CODE }, binding)).toEqual({ connectError: "invalid_state" });
    expect(tokenCalls(s.fetch)).toBe(0);
    expect(s.connections.size).toBe(0);
  });

  it("expired state", async () => {
    const s = setup();
    const nonce = newNonce();
    await s.repo.createState(nonce, UID, NOW - 1000);
    const state = signState({ uid: UID, nonce, exp: NOW / 1000 - 1, bh: BH }, SECRETS.stateSigningSecret);
    expect(await callback(s.app, { code: CODE, state }, BINDING)).toEqual({ connectError: "invalid_state" });

    // Signature still in date but the stored nonce expired: also rejected.
    const nonce2 = newNonce();
    await s.repo.createState(nonce2, UID, NOW);
    const state2 = signState({ uid: UID, nonce: nonce2, exp: NOW / 1000 + 60, bh: BH }, SECRETS.stateSigningSecret);
    expect(await callback(s.app, { code: CODE, state: state2 }, BINDING)).toEqual({
      connectError: "invalid_state",
    });
    expect(tokenCalls(s.fetch)).toBe(0);
  });

  it("replayed state", async () => {
    const s = setup();
    const { state, binding } = await start(s.app);
    expect(await callback(s.app, { code: CODE, state }, binding)).toEqual({ connected: "loc-1" });
    expect(await callback(s.app, { code: CODE, state }, binding)).toEqual({ connectError: "invalid_state" });
    expect(tokenCalls(s.fetch)).toBe(1);

    // A validly signed state whose nonce was never issued (or belongs to someone else).
    const otherUser = newNonce();
    await s.repo.createState(otherUser, "user-2", NOW + 60_000);
    for (const nonce of [newNonce(), otherUser]) {
      const forged = signState({ uid: UID, nonce, exp: NOW / 1000 + 60, bh: BH }, SECRETS.stateSigningSecret);
      expect(await callback(s.app, { code: CODE, state: forged }, BINDING)).toEqual({
        connectError: "invalid_state",
      });
    }
    expect(tokenCalls(s.fetch)).toBe(1);
  });

  it("company token rejected", async () => {
    for (const body of [
      tokenBody({ userType: "Company", locationId: undefined }),
      tokenBody({ userType: "Company" }),
      tokenBody({ locationId: undefined }),
    ]) {
      const s = setup({ fetch: hlFetch({ status: 200, body }) });
      expect(await connect(s)).toEqual({ connectError: "company_token" });
      expect(s.connections.size).toBe(0);
    }
  });

  it("connection cap", async () => {
    const s = setup({ env: { HL_MAX_CONNECTIONS_PER_USER: "2" } });
    let n = 0;
    vi.mocked(s.fetch).mockImplementation(async (input) =>
      String(input).endsWith("/oauth/token")
        ? new Response(JSON.stringify(tokenBody({ locationId: `loc-${++n}` })))
        : new Response(JSON.stringify({ location: { name: "x" } })),
    );
    expect(await connect(s)).toEqual({ connected: "loc-1" });
    expect(await connect(s)).toEqual({ connected: "loc-2" });
    expect(await connect(s)).toEqual({ connectError: "limit_reached" });
    expect(s.connections.size).toBe(2);

    // Reconnecting an existing sub-account at the cap is still allowed.
    n = 0;
    expect(await connect(s)).toEqual({ connected: "loc-1" });
    expect(s.connections.size).toBe(2);
  });

  it("denied or missing code", async () => {
    const s = setup();
    const { state, binding } = await start(s.app);
    expect(await callback(s.app, { error: "access_denied", state }, binding)).toEqual({ connectError: "denied" });
    expect(await callback(s.app, { error: "access_denied", code: CODE, state }, binding)).toEqual({
      connectError: "denied",
    });
    expect(await callback(s.app, { state }, binding)).toEqual({ connectError: "denied" });
    expect(await callback(s.app, {})).toEqual({ connectError: "denied" });
    expect(tokenCalls(s.fetch)).toBe(0);
    expect(s.connections.size).toBe(0);
  });

  it("allows HighLevel's extra query parameters", async () => {
    const s = setup();
    const { state, binding } = await start(s.app);
    expect(await callback(s.app, { code: CODE, state, locationId: "x", extra: "1" }, binding)).toEqual({
      connected: "loc-1",
    });
  });

  it("browser binding: matching cookie connects", async () => {
    const s = setup();
    const { state, binding } = await start(s.app);
    // A percent-encoded cookie value decodes to the same binding.
    expect(await callback(s.app, { code: CODE, state }, encodeURIComponent(binding))).toEqual({
      connected: "loc-1",
    });
  });

  it("browser binding: missing or wrong cookie is browser_mismatch, no exchange, nonce kept", async () => {
    const s = setup();
    const { state, binding } = await start(s.app);
    const other = await start(s.app); // someone else's flow, e.g. an attacker's own binding
    expect(await callback(s.app, { code: CODE, state })).toEqual({ connectError: "browser_mismatch" });
    expect(await callback(s.app, { code: CODE, state }, other.binding)).toEqual({
      connectError: "browser_mismatch",
    });
    expect(await callback(s.app, { code: CODE, state }, "")).toEqual({ connectError: "browser_mismatch" });
    expect(tokenCalls(s.fetch)).toBe(0);
    expect(s.connections.size).toBe(0);
    expect([...s.states.values()].every((st) => st.usedAtMs === null)).toBe(true);

    // The real browser can still finish: the mismatches did not burn the nonce.
    expect(await callback(s.app, { code: CODE, state }, binding)).toEqual({ connected: "loc-1" });
  });

  it("exchange failure", async () => {
    for (const token of [
      { status: 400, body: { error: "invalid_grant" } },
      { status: 401, body: {} },
      { status: 503, body: {} },
      { status: 200, body: { nope: true } },
      { status: 200, body: tokenBody({ locationId: "../../evil" }) },
    ]) {
      const s = setup({ fetch: hlFetch(token) });
      expect(await connect(s), JSON.stringify(token)).toEqual({ connectError: "exchange_failed" });
      expect(s.connections.size).toBe(0);
      expect(tokenCalls(s.fetch)).toBe(1); // never retried
    }
  });

  it("a request the spec validator rejects still redirects with invalid_state", async () => {
    const s = setup();
    const { state, binding } = await start(s.app);
    const longCode = "c".repeat(2049); // over the spec's maxLength
    expect(await callback(s.app, { code: longCode, state }, binding)).toEqual({ connectError: "invalid_state" });
    // A repeated parameter (an array where the spec says string).
    const res = await request(s.app)
      .get(`/v1/oauth/callback?code=${CODE}&state=${state}&state=${state}`)
      .set("Cookie", `__session=${binding}`);
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe(`${APP}/dashboard?connectError=invalid_state`);
    expect(tokenCalls(s.fetch)).toBe(0);
    // The log line names the rejection but never quotes the query.
    expect(s.lines.some((l) => l.includes("rejected_before_handler"))).toBe(true);
    expect(s.lines.join("\n")).not.toContain(longCode);

    // Other paths keep their problem+json answers.
    const other = await request(s.app).get("/v1/oauth/callback/extra");
    expect(other.status).toBe(404);
    expect(other.headers["content-type"]).toMatch(/^application\/problem\+json/);
  });

  it("an unexpected error still redirects", async () => {
    const s = setup();
    s.repo.saveConnection = async () => {
      throw new Error("firestore unavailable");
    };
    expect(await connect(s)).toEqual({ connectError: "exchange_failed" });
    expect(s.lines.some((l) => l.startsWith("error oauth"))).toBe(true);
  });
});

describe("logging", () => {
  it("logs carry no tokens", async () => {
    const s = setup();
    const { state, binding } = await start(s.app);
    await callback(s.app, { code: CODE, state }); // no cookie -> browser_mismatch
    await callback(s.app, { code: CODE, state }, binding);
    await callback(s.app, { code: CODE, state }, binding); // replay -> invalid_state
    const failing = setup({ fetch: hlFetch({ status: 400, body: { access_token: ACCESS } }) });
    await connect(failing);

    const nonce = [...s.states.keys()][0] ?? "";
    const all = [...s.lines, ...failing.lines].join("\n");
    expect(all).toMatch(/oauth/);
    expect(all).toContain(`"outcome":"connected"`);
    for (const secret of [
      ID_TOKEN,
      CODE,
      ACCESS,
      REFRESH,
      state,
      nonce,
      binding,
      SECRETS.clientSecret,
      SECRETS.stateSigningSecret,
    ]) {
      expect(all).not.toContain(secret);
    }
  });
});
