// The HighLevel gateway (S5): issues preview passes and runs a generated
// app's calls to HighLevel. No HTTP here (routes.ts maps the outcomes to
// statuses and problems).
//
// A gateway call runs its checks in the spec's order (AC4): pass still valid
// for the project → function in the pass → known operation and valid params
// → token and scope → rate limit → HighLevel. The sub-account always comes
// from the pass, never from the params.
//
// Logging: one "gateway" line per pass issued, and exactly one per gateway
// call that reached the route (AC7): requestId, passId, uid, projectId,
// locationId, function, outcome, hlStatus, attempts, durationMs and the
// params through redact(). Never the pass, a token or a response body. A call
// whose pass fails verification never reaches the route; the request log
// line records its 401.
import type { components } from "../generated/api.js";
import type { Config } from "../config.js";
import { callOperation, type CallError } from "../highlevel/apiClient.js";
import type { CircuitBreaker } from "../highlevel/breaker.js";
import type { FetchFn } from "../highlevel/oauthClient.js";
import { getOperation, READ_FUNCTIONS, validateParams, type ParamError } from "../highlevel/spec/index.js";
import type { Logger } from "../lib/logger.js";
import { redact } from "../lib/redact.js";
import { gatewayProjectKey, type DeniedDecision, type RateLimiter } from "../lib/tokenBucket.js";
import { TokenError, type AccessGrant } from "../oauth/refresh.js";
import type { ProjectsRepo } from "../projects/repo.js";
import { issuePass, type PassClaims } from "./pass.js";
import type { GatewayRepo } from "./repo.js";

export type PreviewPass = components["schemas"]["PreviewPass"];
export type GatewayResult = components["schemas"]["GatewayResult"];

/** What the gateway needs from the token provider (oauth/refresh.ts). */
export interface AccessProvider {
  getAccess(uid: string, locationId: string, requestId: string): Promise<AccessGrant>;
}

export interface GatewayDeps {
  projects: Pick<ProjectsRepo, "get">;
  repo: GatewayRepo;
  tokens: AccessProvider;
  /** The same limiter instance the other rate-limited routes use. */
  rateLimiter: RateLimiter;
  /** Reads PASS_SIGNING_SECRET (per call: secrets don't exist at deploy analysis). */
  passSecret: () => string;
  /** HighLevel fetch; defaults to the global fetch. Tests pass recorded responses. */
  fetch?: FetchFn;
  /** Defaults to one breaker per app instance, from config.gateway. */
  breaker?: CircuitBreaker;
  /** Clock, epoch ms; tests pin it. */
  now?: () => number;
  /** Wait between HighLevel retries; tests skip it. */
  sleep?: (ms: number) => Promise<void>;
}

export interface GatewayContext {
  deps: GatewayDeps;
  breaker: CircuitBreaker;
  config: Pick<Config, "previewPassTtlSeconds" | "gateway" | "highLevel">;
  logger: Logger;
}

const MS_PER_SECOND = 1000;

function nowOf(ctx: GatewayContext): number {
  return (ctx.deps.now ?? Date.now)();
}

/**
 * Retry-After for a temporary failure that carries no wait of its own (a
 * busy or failing token refresh, a HighLevel 429 without Retry-After): the
 * longest backoff our own retries use (HL_READ_RETRY_MAX_DELAY_MS), rounded
 * up to seconds.
 */
export function fallbackRetryAfterSeconds(config: GatewayContext["config"]): number {
  return Math.max(1, Math.ceil(config.gateway.readRetryMaxDelayMs / MS_PER_SECOND));
}

// ---------- preview pass ----------

export type IssueOutcome =
  | { ok: true; pass: PreviewPass }
  | { ok: false; kind: "not_found" }
  /** `subAccount`: the sub-account's name if known, else its ID (for the problem detail). */
  | { ok: false; kind: "not_connected"; subAccount: string };

/**
 * Issues a pass for one of the caller's live projects whose sub-account is
 * connected. A missing, foreign or deleted project is not_found (the same
 * 404 as S4).
 */
export async function issuePreviewPass(
  ctx: GatewayContext,
  uid: string,
  projectId: string,
  requestId: string,
): Promise<IssueOutcome> {
  const base = { requestId, step: "pass", uid, projectId };
  const project = await ctx.deps.projects.get(uid, projectId);
  if (project === null) {
    ctx.logger.warn("gateway", { ...base, outcome: "not_found" });
    return { ok: false, kind: "not_found" };
  }
  const { locationId } = project;
  const location = await ctx.deps.repo.getLocation(uid, locationId);
  if (location === null || location.status !== "connected") {
    ctx.logger.warn("gateway", { ...base, locationId, outcome: "not_connected" });
    return { ok: false, kind: "not_connected", subAccount: location?.name ?? locationId };
  }

  // Every read operation until a generation has saved a manifest (S5 spec
  // note a); after that, only the manifest's functions (S6 AC11), kept to
  // known read operations so a stored list can never widen the pass.
  const functions =
    project.manifestFunctions === null
      ? [...READ_FUNCTIONS]
      : READ_FUNCTIONS.filter((fn) => project.manifestFunctions?.includes(fn) === true);
  const issued = await issuePass(
    ctx.deps.passSecret(),
    { uid, projectId, locationId, functions, passVersion: project.passVersion },
    nowOf(ctx),
    ctx.config.previewPassTtlSeconds,
  );
  ctx.logger.info("gateway", { ...base, locationId, outcome: "pass_issued", passId: issued.claims.jti });
  return {
    ok: true,
    pass: {
      pass: issued.token,
      expiresAt: new Date(issued.claims.exp * MS_PER_SECOND).toISOString(),
      locationId,
      functions,
    },
  };
}

// ---------- gateway call ----------

/**
 * Why a call failed; routes.ts maps each kind to a status and problem, and
 * the kind is the audit line's `outcome`.
 */
export type GatewayFailure =
  /** The project is gone, or its passVersion moved on (revoked). */
  | { kind: "stale_pass" }
  | { kind: "forbidden"; fn: string }
  /** Allowed by the pass but not in the spec files. */
  | { kind: "unknown_function"; fn: string }
  | { kind: "invalid_params"; errors: ParamError[] }
  | { kind: "not_connected" }
  | { kind: "reconnect_required" }
  | { kind: "missing_scope"; scope: string }
  /** The token refresh is busy elsewhere or HighLevel's token endpoint failed. */
  | { kind: "token_unavailable"; retryAfterSeconds: number }
  /** HighLevel rejected our client credentials (an operator problem). */
  | { kind: "misconfigured" }
  | { kind: "rate_limited"; decision: DeniedDecision }
  | { kind: "breaker_open"; retryAfterSeconds: number }
  /** HighLevel's 401: the token was refused (connection status unchanged, spec note d). */
  | { kind: "hl_unauthorized" }
  /** HighLevel's 404, and its 403 (a record of another location): no such record here. */
  | { kind: "hl_not_found" }
  /** HighLevel's 400/422. */
  | { kind: "hl_rejected" }
  /** HighLevel's 429, still after our retries. */
  | { kind: "hl_rate_limited"; retryAfterSeconds: number }
  /** Any other HighLevel status, a timeout, a network error or an unreadable 2xx. */
  | { kind: "hl_error"; reason: "http_error" | "timeout" | "network" | "invalid_response" };

export type GatewayOutcome = { ok: true; data: GatewayResult } | { ok: false; failure: GatewayFailure };

export interface GatewayCall {
  pass: PassClaims;
  resource: string;
  operation: string;
  /** The request body (undefined when none was sent). */
  body: unknown;
  requestId: string;
}

/** Fields of the audit line filled in as the checks progress. */
interface Audit {
  hlStatus: number | null;
  attempts: number;
  params?: unknown;
  errors?: string[];
}

/** Runs one gateway call and writes its audit line, whatever the outcome (a throw included). */
export async function callGateway(ctx: GatewayContext, call: GatewayCall): Promise<GatewayOutcome> {
  const started = nowOf(ctx);
  const audit: Audit = { hlStatus: null, attempts: 0 };
  let outcome: GatewayOutcome | undefined;
  try {
    outcome = await runChecks(ctx, call, audit);
    return outcome;
  } finally {
    const { pass } = call;
    const name = outcome === undefined ? "error" : outcome.ok ? "ok" : outcome.failure.kind;
    const level = name === "ok" ? "info" : name === "error" || name === "misconfigured" ? "error" : "warn";
    ctx.logger[level]("gateway", {
      requestId: call.requestId,
      passId: pass.jti,
      uid: pass.sub,
      projectId: pass.pid,
      locationId: pass.loc,
      function: `${call.resource}.${call.operation}`,
      outcome: name,
      hlStatus: audit.hlStatus,
      attempts: audit.attempts,
      durationMs: nowOf(ctx) - started,
      ...(audit.params !== undefined ? { params: auditParams(audit.params) } : {}),
      ...(audit.errors !== undefined ? { errors: audit.errors } : {}),
    });
  }
}

/** Free-text params: names, phones, emails typed by a person; never logged in clear. */
const FREE_TEXT_PARAMS = ["query"];

/** The params for the audit line: free text as its length only, the rest through redact(). */
function auditParams(params: unknown): unknown {
  if (typeof params !== "object" || params === null || Array.isArray(params)) return redact(params);
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(params)) {
    if (FREE_TEXT_PARAMS.includes(key) && typeof value === "string") out[`${key}Length`] = value.length;
    else out[key] = redact(value);
  }
  return out;
}

const fail = (failure: GatewayFailure): GatewayOutcome => ({ ok: false, failure });

async function runChecks(ctx: GatewayContext, call: GatewayCall, audit: Audit): Promise<GatewayOutcome> {
  const { pass, requestId } = call;

  // 1. The pass's signature and expiry were checked by the security handler;
  //    here, that it still matches a live project of its user (revocation).
  const project = await ctx.deps.projects.get(pass.sub, pass.pid);
  if (project === null || project.passVersion !== pass.pv || project.locationId !== pass.loc) {
    return fail({ kind: "stale_pass" });
  }

  // 2. Allowed by the pass, checked before the lookup so a 403 never reveals
  //    which functions exist.
  const fn = `${call.resource}.${call.operation}`;
  if (!pass.fns.includes(fn)) return fail({ kind: "forbidden", fn });
  const op = getOperation(call.resource, call.operation);
  if (op === undefined) return fail({ kind: "unknown_function", fn });

  // 3. Params against the operation's schema (which has no locationId).
  const params = call.body ?? {};
  const errors = validateParams(op, params);
  if (errors.length > 0) {
    audit.errors = errors.map((e) => e.path);
    return fail({ kind: "invalid_params", errors });
  }
  audit.params = params;

  // 4. Token (refreshed when due) and the scope the operation needs.
  let grant: AccessGrant;
  try {
    grant = await ctx.deps.tokens.getAccess(pass.sub, pass.loc, requestId);
  } catch (err) {
    if (!(err instanceof TokenError)) throw err;
    return fail(tokenFailure(ctx, err));
  }
  if (!grant.scopes.includes(op.scope)) return fail({ kind: "missing_scope", scope: op.scope });

  // 5. Rate limit per project.
  const decision = await ctx.deps.rateLimiter.take(gatewayProjectKey(pass.pid), ctx.config.gateway.rateLimit);
  if (!decision.allowed) return fail({ kind: "rate_limited", decision });

  // 6. HighLevel.
  const { gateway, highLevel } = ctx.config;
  const result = await callOperation({
    op,
    // An object: the schema's `type: object` passed above.
    params: params as Record<string, unknown>,
    locationId: pass.loc,
    accessToken: grant.accessToken,
    deps: {
      apiBaseUrl: highLevel.apiBaseUrl,
      requestTimeoutMs: highLevel.requestTimeoutMs,
      deadlineMs: gateway.deadlineMs,
      retry: {
        maxAttempts: gateway.readRetryMaxAttempts,
        baseDelayMs: gateway.readRetryBaseDelayMs,
        maxDelayMs: gateway.readRetryMaxDelayMs,
      },
      breaker: ctx.breaker,
      fetch: ctx.deps.fetch,
      now: ctx.deps.now,
      sleep: ctx.deps.sleep,
    },
  });
  if (result.ok) {
    audit.hlStatus = result.hlStatus;
    audit.attempts = result.attempts;
    return { ok: true, data: result.data as GatewayResult };
  }
  const { error } = result;
  audit.attempts = error.attempts;
  if (error.kind === "invalid_params") audit.errors = error.errors.map((e) => e.path);
  if (error.kind === "http_error" || error.kind === "invalid_response") audit.hlStatus = error.hlStatus;
  return fail(callFailure(ctx, error));
}

function tokenFailure(ctx: GatewayContext, err: TokenError): GatewayFailure {
  switch (err.kind) {
    case "not_connected":
      return { kind: "not_connected" };
    case "reconnect_required":
      return { kind: "reconnect_required" };
    case "busy":
    case "upstream":
      return { kind: "token_unavailable", retryAfterSeconds: fallbackRetryAfterSeconds(ctx.config) };
    case "misconfigured":
      return { kind: "misconfigured" };
  }
}

function callFailure(ctx: GatewayContext, error: CallError): GatewayFailure {
  switch (error.kind) {
    case "invalid_params":
      return { kind: "invalid_params", errors: error.errors };
    case "breaker_open":
      return { kind: "breaker_open", retryAfterSeconds: error.retryAfterSeconds };
    case "timeout":
    case "network":
    case "invalid_response":
      return { kind: "hl_error", reason: error.kind };
    case "http_error":
      break;
  }
  const status = error.hlStatus;
  if (status === 401) return { kind: "hl_unauthorized" };
  if (status === 403 || status === 404) return { kind: "hl_not_found" };
  if (status === 400 || status === 422) return { kind: "hl_rejected" };
  if (status === 429) {
    return { kind: "hl_rate_limited", retryAfterSeconds: error.retryAfterSeconds ?? fallbackRetryAfterSeconds(ctx.config) };
  }
  return { kind: "hl_error", reason: "http_error" };
}
