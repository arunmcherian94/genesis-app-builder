// OAuth connect flow (S3): start builds HighLevel's authorize URL with a
// signed one-time state; the callback checks the state, exchanges the code
// and stores the connection. No HTTP here (routes.ts maps the results).
//
// Logging: one "oauth" line per start and per callback outcome, with
// requestId, uid and locationId. Never the code, state, nonce, browser
// binding, tokens or client secret.
import type { HighLevelConfig } from "../config.js";
import {
  exchangeCode,
  getLocationName,
  HighLevelError,
  type FetchFn,
  type TokenSet,
} from "../highlevel/oauthClient.js";
import type { Logger } from "../lib/logger.js";
import type { OAuthRepo } from "./repo.js";
import { bindingMatches, hashBinding, newBrowserBinding, newNonce, signState, verifyState } from "./state.js";

export interface OAuthSecrets {
  clientId: string;
  clientSecret: string;
  stateSigningSecret: string;
}

export interface OAuthDeps {
  repo: OAuthRepo;
  /** Read at request time (Secret Manager values exist only then). */
  secrets: () => OAuthSecrets;
  /** Outbound fetch for HighLevel; tests pass recorded responses. */
  fetch?: FetchFn;
  /** Clock, epoch ms; tests pin it. */
  now?: () => number;
}

export interface OAuthContext {
  config: HighLevelConfig;
  deps: OAuthDeps;
  logger: Logger;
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
  /** The raw browser binding from the `__session` cookie, if any. */
  binding?: string | undefined;
}

export interface StartResult {
  authorizeUrl: string;
  /** Raw value for the browser's `__session` cookie; only its hash is in the state. */
  browserBinding: string;
}

/**
 * A locationId becomes part of Firestore document paths, so anything outside
 * HighLevel's ID alphabet (a "/" above all) is refused rather than stored.
 */
const LOCATION_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * Shortest acceptable state-signing secret (32 bytes, the HMAC-SHA256 output
 * size). A security floor, not a tunable: an empty or short secret would make
 * forged states cheap, so start and callback fail closed instead.
 */
const MIN_STATE_SECRET_LENGTH = 32;

function loadSecrets(deps: OAuthDeps): OAuthSecrets {
  const s = deps.secrets();
  if (!s.clientId || !s.clientSecret || s.stateSigningSecret.length < MIN_STATE_SECRET_LENGTH) {
    throw new Error("OAuth secrets are missing or too short");
  }
  return s;
}

export async function startOAuth(ctx: OAuthContext, uid: string, requestId: string): Promise<StartResult> {
  const { config, deps } = ctx;
  const nowMs = (deps.now ?? Date.now)();
  // Whole seconds, so the stored expiry and the signed one are identical.
  const exp = Math.floor(nowMs / 1000) + config.stateTtlSeconds;
  const nonce = newNonce();
  const browserBinding = newBrowserBinding();
  const secrets = loadSecrets(deps);

  await deps.repo.createState(nonce, uid, exp * 1000);
  const state = signState({ uid, nonce, exp, bh: hashBinding(browserBinding) }, secrets.stateSigningSecret);

  const url = new URL(config.authorizeUrl);
  url.search = new URLSearchParams({
    response_type: "code",
    client_id: secrets.clientId,
    redirect_uri: config.redirectUri,
    scope: config.scopes.join(" "),
    state,
  }).toString();

  ctx.logger.info("oauth", { requestId, step: "start", uid });
  return { authorizeUrl: url.toString(), browserBinding };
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

  // 2. Our signature and expiry; then the browser binding (login-CSRF, P11);
  // only then the one-time nonce (replay), so a request from the wrong
  // browser cannot burn the real user's state.
  const secrets = loadSecrets(deps);
  if (!query.state) return fail("invalid_state", { reason: "no_state" });
  const verified = verifyState(query.state, secrets.stateSigningSecret, nowMs);
  if (!verified.ok) return fail("invalid_state", { reason: verified.reason });
  const { uid, nonce, bh } = verified.payload;
  if (!bindingMatches(query.binding, bh)) {
    return fail("browser_mismatch", { uid, reason: query.binding ? "cookie_mismatch" : "no_cookie" });
  }
  if (!(await deps.repo.consumeState(nonce, uid, nowMs))) {
    return fail("invalid_state", { reason: "nonce_rejected", uid });
  }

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
    return fail("exchange_failed", { uid, reason: err.kind, hlStatus: err.status });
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
