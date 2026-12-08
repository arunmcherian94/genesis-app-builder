// OAuth connect flow (S3): start builds HighLevel's authorize URL with a
// random single-use state; the callback checks the state, exchanges the code
// and stores the connection. No HTTP here (routes.ts maps the results).
//
// Logging: one "oauth" line per start and per callback outcome, with
// requestId, uid and locationId. Never the code, state (or its hash), the
// cookie, tokens or client secret.
import type { HighLevelConfig, RateLimitConfig } from "../config.js";
import {
  exchangeCode,
  getLocationName,
  HighLevelError,
  type FetchFn,
  type TokenSet,
} from "../highlevel/oauthClient.js";
import type { Logger } from "../lib/logger.js";
import type { RateLimiter } from "../lib/tokenBucket.js";
import type { OAuthRepo } from "./repo.js";
import { cookieMatchesState, hashState, newState } from "./state.js";

export interface OAuthSecrets {
  clientId: string;
  clientSecret: string;
}

export interface OAuthDeps {
  repo: OAuthRepo;
  /** Read at request time (Secret Manager values exist only then). */
  secrets: () => OAuthSecrets;
  /** Outbound fetch for HighLevel; tests pass recorded responses. */
  fetch?: FetchFn;
  /** Clock, epoch ms; tests pin it. */
  now?: () => number;
  /** Token buckets for the per-user start limit (Firestore when deployed, a fake in tests). */
  rateLimiter: RateLimiter;
}

export interface OAuthContext {
  config: HighLevelConfig;
  deps: OAuthDeps;
  logger: Logger;
  /** Per-user limit on POST /v1/oauth/start (config.oauthStartRateLimit). */
  startRateLimit: RateLimitConfig;
}

/** The `connectError` values the dashboard understands (S3 P1). */
export type ConnectErrorKind =
  | "invalid_state"
  | "browser_mismatch"
  | "denied"
  | "company_token"
  | "limit_reached"
  | "exchange_failed";

export type CallbackOutcome = { ok: true; locationId: string } | { ok: false; kind: ConnectErrorKind };

export interface CallbackQuery {
  code?: string | undefined;
  state?: string | undefined;
  error?: string | undefined;
  /** The `__session` cookie, which must equal `state`, if any. */
  cookie?: string | undefined;
}

export interface StartResult {
  authorizeUrl: string;
  /** The same value as the URL's `state`, for the browser's `__session` cookie. */
  browserBinding: string;
}

/**
 * A locationId becomes part of Firestore document paths, so anything outside
 * HighLevel's ID alphabet (a "/" above all) is refused rather than stored.
 * Same pattern as ProjectCreate.locationId in openapi.yaml and the gateway's
 * ID check, so every connected sub-account can be used for a project.
 * `__…__` is excluded: Firestore reserves those document IDs.
 */
const LOCATION_ID_RE = /^(?!__.*__$)[A-Za-z0-9_-]{1,64}$/;

/** Start and callback fail closed when a client credential is missing. */
function loadSecrets(deps: OAuthDeps): OAuthSecrets {
  const s = deps.secrets();
  if (!s.clientId || !s.clientSecret) throw new Error("OAuth secrets are missing");
  return s;
}

export async function startOAuth(ctx: OAuthContext, uid: string, requestId: string): Promise<StartResult> {
  const { config, deps } = ctx;
  const nowMs = (deps.now ?? Date.now)();
  const secrets = loadSecrets(deps);
  const state = newState();
  await deps.repo.createState(hashState(state), uid, nowMs + config.stateTtlSeconds * 1000);

  const url = new URL(config.authorizeUrl);
  url.search = new URLSearchParams({
    response_type: "code",
    client_id: secrets.clientId,
    redirect_uri: config.redirectUri,
    scope: config.scopes.join(" "),
    // A draft/test app's install page never loads without it (found on the live connect).
    ...(config.appVersionId !== undefined ? { version_id: config.appVersionId } : {}),
    state,
  }).toString();

  ctx.logger.info("oauth", { requestId, step: "start", uid });
  return { authorizeUrl: url.toString(), browserBinding: state };
}

export async function handleCallback(
  ctx: OAuthContext,
  query: CallbackQuery,
  requestId: string,
): Promise<CallbackOutcome> {
  const { config, deps, logger } = ctx;
  const nowMs = (deps.now ?? Date.now)();
  const base = { requestId, step: "callback" };
  const fail = (kind: ConnectErrorKind, fields: Record<string, unknown> = {}): CallbackOutcome => {
    logger.warn("oauth", { ...base, outcome: kind, ...fields });
    return { ok: false, kind };
  };

  // 1. The user said no on HighLevel's screen, or there is nothing to exchange.
  // HighLevel's `error` value is not logged: it is free text from a URL.
  if (query.error !== undefined || !query.code) {
    return fail("denied", { reason: query.error !== undefined ? "error_param" : "no_code" });
  }

  // 2. The state must be present and exactly equal the browser's cookie
  // (login-CSRF, P11); only then is the stored single-use state consumed
  // (unknown, used or expired is rejected), so a request from the wrong
  // browser cannot burn the real user's state. The uid comes from the
  // stored state, never from the request.
  const secrets = loadSecrets(deps);
  if (!query.state) return fail("invalid_state", { reason: "no_state" });
  if (!cookieMatchesState(query.cookie, query.state)) {
    return fail("browser_mismatch", { reason: query.cookie ? "cookie_mismatch" : "no_cookie" });
  }
  const uid = await deps.repo.consumeState(hashState(query.state), nowMs);
  if (uid === null) return fail("invalid_state", { reason: "state_rejected" });

  // 3. Code exchange. Not retried: the code is single-use.
  let tokens: TokenSet;
  try {
    tokens = await exchangeCode(
      query.code,
      { clientId: secrets.clientId, clientSecret: secrets.clientSecret, redirectUri: config.redirectUri },
      {
        tokenUrl: config.tokenUrl,
        apiVersion: config.apiVersion,
        timeoutMs: config.requestTimeoutMs,
        ...fetchOpt(deps),
      },
    );
  } catch (err) {
    if (!(err instanceof HighLevelError)) throw err;
    if (err.kind === "invalid_client") {
      // Our client credentials, not the user: an operator problem, so error level.
      logger.error("oauth", {
        ...base,
        outcome: "exchange_failed",
        uid,
        reason: err.kind,
        hlStatus: err.status,
        hlDetail: err.hlDetail,
      });
      return { ok: false, kind: "exchange_failed" };
    }
    return fail("exchange_failed", { uid, reason: err.kind, hlStatus: err.status, hlDetail: err.hlDetail });
  }

  // 4. A project needs a sub-account token (S3 P6).
  const { locationId } = tokens;
  if (tokens.userType !== "Location" || locationId === undefined) {
    return fail("company_token", { uid, userType: tokens.userType });
  }
  if (!LOCATION_ID_RE.test(locationId)) {
    return fail("exchange_failed", { uid, reason: "bad_location_id" });
  }

  // 5. Name is cosmetic; null when the lookup fails (S3 P5).
  const locationName = await getLocationName(tokens.accessToken, locationId, {
    apiBaseUrl: config.apiBaseUrl,
    apiVersion: config.apiVersion,
    timeoutMs: config.requestTimeoutMs,
    ...fetchOpt(deps),
  });

  // 6. Both documents in one transaction, with the per-user cap (D22).
  const saved = await deps.repo.saveConnection(
    {
      uid,
      locationId,
      companyId: tokens.companyId ?? null,
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      expiresAtMs: nowMs + tokens.expiresIn * 1000,
      scopes: tokens.scopes,
      locationName,
    },
    config.maxConnectionsPerUser,
    nowMs,
  );
  if (saved === "limit_reached") {
    return fail("limit_reached", { uid, locationId, max: config.maxConnectionsPerUser });
  }

  logger.info("oauth", { ...base, outcome: "connected", uid, locationId, named: locationName !== null });
  return { ok: true, locationId };
}

/** Spreads `fetch` only when set (exactOptionalPropertyTypes-safe). */
function fetchOpt(deps: OAuthDeps): { fetch?: FetchFn } {
  return deps.fetch !== undefined ? { fetch: deps.fetch } : {};
}
