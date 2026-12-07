// Runtime configuration for the functions. Every value comes from
// process.env with a default here; nothing else reads process.env directly.
// Each key is documented in .env.example.

export interface Config {
  /** Region for every function (setGlobalOptions). */
  region: string;
  /** Maximum run time of a single function invocation, in seconds. */
  timeoutSeconds: number;
  /**
   * Origins allowed to call the API from a browser. Each entry is an exact
   * origin or a pattern where `*` stands for one DNS-label fragment.
   */
  corsAllowedOrigins: string[];
  /** Most instances the function may scale to (setGlobalOptions). */
  maxInstances: number;
  /** Largest JSON request body accepted, in bytes; larger gets 413. */
  jsonBodyLimitBytes: number;
  /** HighLevel OAuth and connections (S3). */
  highLevel: HighLevelConfig;
  /** Base URL of the Genesis web app; the OAuth callback redirects here. */
  appBaseUrl: string;
  /** Most projects GET /v1/projects returns (newest first, no cursor; S4 note c). */
  projectsListLimit: number;
  /** Lifetime of a preview pass, in seconds (D25: one hour, no renewal). */
  previewPassTtlSeconds: number;
  /** HighLevel gateway: rate limit, retries, deadline, breaker (S5). */
  gateway: GatewayConfig;
  /** Rate limit of POST /v1/oauth/start, per user. */
  oauthStartRateLimit: RateLimitConfig;
}

/** Token bucket settings: sustained rate and burst size. */
export interface RateLimitConfig {
  perMinute: number;
  burst: number;
}

export interface GatewayConfig {
  /** Per project. */
  rateLimit: RateLimitConfig;
  /** Overall time budget of one gateway call, retries included, in milliseconds. */
  deadlineMs: number;
  /** Most attempts of a read (the first try included). */
  readRetryMaxAttempts: number;
  /** Backoff base: the cap of the first retry's random wait, doubled per retry, in milliseconds. */
  readRetryBaseDelayMs: number;
  /** Largest backoff cap of any retry, in milliseconds (a `Retry-After` from HighLevel overrides it). */
  readRetryMaxDelayMs: number;
  /** Consecutive 5xx or timeouts that open a sub-account's breaker. */
  breakerFailureThreshold: number;
  /** How long an open breaker fails fast before one trial call, in seconds. */
  breakerCooldownSeconds: number;
}

export interface HighLevelConfig {
  /** HighLevel's sub-account picker (authorize) URL. */
  authorizeUrl: string;
  /** Token endpoint for code exchange and refresh. */
  tokenUrl: string;
  /** Base URL of HighLevel's REST API. */
  apiBaseUrl: string;
  /** `Version` header sent on every HighLevel call (token endpoint and REST API). */
  apiVersion: string;
  /** Scopes requested on connect (sent space-separated). */
  scopes: string[];
  /** HL_APP_VERSION_ID: sent as `version_id` on the authorize URL when set (a draft app needs it). */
  appVersionId?: string | undefined;
  /** Redirect URI registered on the HighLevel app; must match exactly. */
  redirectUri: string;
  /** Lifetime of a single-use OAuth `state`, in seconds. */
  stateTtlSeconds: number;
  /** Timeout of each outbound HighLevel call, in milliseconds. */
  requestTimeoutMs: number;
  /** Most connected sub-accounts per user (D22). */
  maxConnectionsPerUser: number;
  /** Refresh a token this many seconds before it expires. */
  tokenRefreshSkewSeconds: number;
  /** How long a refresh lock is held before another caller may take over. */
  refreshLockSeconds: number;
}

/**
 * Longest run time a 2nd-gen HTTP function can have (platform limit, 3600 s).
 * A larger FUNCTION_TIMEOUT_SECONDS would be rejected at deploy time, so fail
 * at load instead.
 */
export const MAX_FUNCTION_TIMEOUT_SECONDS = 3600;

/**
 * Upper bound for FUNCTION_MAX_INSTANCES: 100 is the platform's own default
 * cap for a 2nd-gen function. The cap is there to bound what a flood can
 * cost, so going past the platform default is a decision worth a code change,
 * not an env tweak.
 */
export const MAX_FUNCTION_INSTANCES = 100;

/**
 * Upper bound for JSON_BODY_LIMIT_BYTES (10 MiB). Well under the 32 MiB
 * request limit of an HTTP function; no endpoint needs bodies near it.
 */
export const MAX_JSON_BODY_LIMIT_BYTES = 10 * 1024 * 1024;

/**
 * Upper bound for OAUTH_STATE_TTL_SECONDS (1 h). HighLevel's codes live 5
 * minutes; a state that outlives a whole sign-in session buys nothing.
 */
export const MAX_OAUTH_STATE_TTL_SECONDS = 3600;

/** Upper bound for HL_REQUEST_TIMEOUT_MS (60 s), well inside the function timeout. */
export const MAX_HL_REQUEST_TIMEOUT_MS = 60_000;

/**
 * Upper bound for PROJECTS_LIST_LIMIT. Each listed project is one Firestore
 * read and roughly 1 KB of response; past a few hundred, the list needs a
 * cursor (deferred), not a bigger cap.
 */
export const MAX_PROJECTS_LIST_LIMIT = 500;

/** Upper bound for PREVIEW_PASS_TTL_SECONDS: the pass is not renewed, so one hour at most. */
export const MAX_PREVIEW_PASS_TTL_SECONDS = 3600;

/** Upper bound for GATEWAY_DEADLINE_MS (30 s), well inside the function timeout. */
export const MAX_GATEWAY_DEADLINE_MS = 30_000;

/** Upper bound for HL_READ_RETRY_MAX_ATTEMPTS: more would blow the deadline on backoff alone. */
export const MAX_READ_RETRY_ATTEMPTS = 5;

export const DEFAULTS = {
  region: "asia-south1",
  timeoutSeconds: 540,
  // Deliberate low cap for now (D34): bounds the cost of a flood; during one,
  // real users may see slow or failed requests.
  maxInstances: 10,
  // Express's own default (100 KiB); raise when an endpoint needs more.
  jsonBodyLimitBytes: 100 * 1024,
  appBaseUrl: "https://genesis-app-builder-989e5.web.app",
  projectsListLimit: 100,
  previewPassTtlSeconds: 3600,
  gateway: {
    rateLimit: { perMinute: 60, burst: 20 },
    deadlineMs: 10_000,
    readRetryMaxAttempts: 3,
    readRetryBaseDelayMs: 250,
    readRetryMaxDelayMs: 2000,
    breakerFailureThreshold: 5,
    breakerCooldownSeconds: 30,
  },
  oauthStartRateLimit: { perMinute: 10, burst: 5 },
  highLevel: {
    // HighLevel's docs say to copy the app's "Installation URL"; this base plus
    // our own parameters is to be verified on the first live connect (S3 P3).
    authorizeUrl: "https://marketplace.gohighlevel.com/oauth/chooselocation",
    tokenUrl: "https://services.leadconnectorhq.com/oauth/token",
    apiBaseUrl: "https://services.leadconnectorhq.com",
    // HighLevel's reference pages for POST /oauth/token and
    // GET /locations/{locationId} both document `Version: v3`.
    apiVersion: "v3",
    // The 11 scopes registered on the HighLevel app (D29).
    scopes: [
      "contacts.readonly",
      "conversations.readonly",
      "conversations/message.readonly",
      "calendars.readonly",
      "calendars/events.readonly",
      "locations.readonly",
      "locations/customValues.readonly",
      "locations/tags.readonly",
      "contacts.write",
      "calendars/events.write",
      "conversations/message.write",
    ],
    redirectUri: "https://genesis-app-builder-989e5.web.app/v1/oauth/callback",
    stateTtlSeconds: 600,
    requestTimeoutMs: 10_000,
    maxConnectionsPerUser: 10,
    tokenRefreshSkewSeconds: 300,
    refreshLockSeconds: 30,
  },
  corsAllowedOrigins: [
    // Firebase Hosting (deployed frontend)
    "https://genesis-app-builder-989e5.web.app",
    "https://genesis-app-builder-989e5.firebaseapp.com",
    // Vite dev server
    "http://localhost:5173",
    // Hosting emulator
    "http://localhost:5000",
    "http://127.0.0.1:5000",
    // Sandpack bundler, e.g. https://2-19-8-sandpack.codesandbox.io
    "https://*-sandpack.codesandbox.io",
  ],
} as const;

type Env = Record<string, string | undefined>;

/** Builds the config from an environment (process.env by default). */
export function loadConfig(env: Env = process.env): Config {
  return {
    region: nonEmpty(env.FUNCTIONS_REGION) ?? DEFAULTS.region,
    timeoutSeconds: positiveInt(
      "FUNCTION_TIMEOUT_SECONDS",
      env.FUNCTION_TIMEOUT_SECONDS,
      DEFAULTS.timeoutSeconds,
      MAX_FUNCTION_TIMEOUT_SECONDS,
    ),
    corsAllowedOrigins: originList(env.CORS_ALLOWED_ORIGINS) ?? [
      ...DEFAULTS.corsAllowedOrigins,
    ],
    maxInstances: positiveInt(
      "FUNCTION_MAX_INSTANCES",
      env.FUNCTION_MAX_INSTANCES,
      DEFAULTS.maxInstances,
      MAX_FUNCTION_INSTANCES,
    ),
    jsonBodyLimitBytes: positiveInt(
      "JSON_BODY_LIMIT_BYTES",
      env.JSON_BODY_LIMIT_BYTES,
      DEFAULTS.jsonBodyLimitBytes,
      MAX_JSON_BODY_LIMIT_BYTES,
    ),
    appBaseUrl: trimSlash(nonEmpty(env.APP_BASE_URL) ?? DEFAULTS.appBaseUrl),
    projectsListLimit: positiveInt(
      "PROJECTS_LIST_LIMIT",
      env.PROJECTS_LIST_LIMIT,
      DEFAULTS.projectsListLimit,
      MAX_PROJECTS_LIST_LIMIT,
    ),
    previewPassTtlSeconds: positiveInt(
      "PREVIEW_PASS_TTL_SECONDS",
      env.PREVIEW_PASS_TTL_SECONDS,
      DEFAULTS.previewPassTtlSeconds,
      MAX_PREVIEW_PASS_TTL_SECONDS,
    ),
    gateway: loadGateway(env),
    oauthStartRateLimit: {
      perMinute: positiveInt(
        "OAUTH_START_RATE_LIMIT_PER_MINUTE",
        env.OAUTH_START_RATE_LIMIT_PER_MINUTE,
        DEFAULTS.oauthStartRateLimit.perMinute,
      ),
      burst: positiveInt(
        "OAUTH_START_RATE_LIMIT_BURST",
        env.OAUTH_START_RATE_LIMIT_BURST,
        DEFAULTS.oauthStartRateLimit.burst,
      ),
    },
    highLevel: loadHighLevel(env),
  };
}

function loadGateway(env: Env): GatewayConfig {
  const d = DEFAULTS.gateway;
  return {
    rateLimit: {
      perMinute: positiveInt(
        "GATEWAY_RATE_LIMIT_PER_MINUTE",
        env.GATEWAY_RATE_LIMIT_PER_MINUTE,
        d.rateLimit.perMinute,
      ),
      burst: positiveInt("GATEWAY_RATE_LIMIT_BURST", env.GATEWAY_RATE_LIMIT_BURST, d.rateLimit.burst),
    },
    deadlineMs: positiveInt("GATEWAY_DEADLINE_MS", env.GATEWAY_DEADLINE_MS, d.deadlineMs, MAX_GATEWAY_DEADLINE_MS),
    readRetryMaxAttempts: positiveInt(
      "HL_READ_RETRY_MAX_ATTEMPTS",
      env.HL_READ_RETRY_MAX_ATTEMPTS,
      d.readRetryMaxAttempts,
      MAX_READ_RETRY_ATTEMPTS,
    ),
    readRetryBaseDelayMs: positiveInt(
      "HL_READ_RETRY_BASE_DELAY_MS",
      env.HL_READ_RETRY_BASE_DELAY_MS,
      d.readRetryBaseDelayMs,
      MAX_GATEWAY_DEADLINE_MS,
    ),
    readRetryMaxDelayMs: positiveInt(
      "HL_READ_RETRY_MAX_DELAY_MS",
      env.HL_READ_RETRY_MAX_DELAY_MS,
      d.readRetryMaxDelayMs,
      MAX_GATEWAY_DEADLINE_MS,
    ),
    breakerFailureThreshold: positiveInt(
      "BREAKER_FAILURE_THRESHOLD",
      env.BREAKER_FAILURE_THRESHOLD,
      d.breakerFailureThreshold,
    ),
    breakerCooldownSeconds: positiveInt(
      "BREAKER_COOLDOWN_SECONDS",
      env.BREAKER_COOLDOWN_SECONDS,
      d.breakerCooldownSeconds,
    ),
  };
}

function loadHighLevel(env: Env): HighLevelConfig {
  const config = readHighLevel(env);
  // The refresh lock must outlive the holder's HighLevel call with room to
  // spare (the call plus the writes around it); otherwise a slow but healthy
  // refresh loses its lock and a second caller spends the same single-use
  // refresh token. Twice the request timeout is the floor.
  if (config.refreshLockSeconds * 1000 <= 2 * config.requestTimeoutMs) {
    throw new Error(
      `HL_REFRESH_LOCK_SECONDS (${config.refreshLockSeconds}) must be longer than twice HL_REQUEST_TIMEOUT_MS ` +
        `(${config.requestTimeoutMs} ms), i.e. more than ${(2 * config.requestTimeoutMs) / 1000} s`,
    );
  }
  return config;
}

function readHighLevel(env: Env): HighLevelConfig {
  const d = DEFAULTS.highLevel;
  return {
    authorizeUrl: nonEmpty(env.HL_AUTHORIZE_URL) ?? d.authorizeUrl,
    tokenUrl: nonEmpty(env.HL_TOKEN_URL) ?? d.tokenUrl,
    apiBaseUrl: trimSlash(nonEmpty(env.HL_API_BASE_URL) ?? d.apiBaseUrl),
    apiVersion: nonEmpty(env.HL_API_VERSION) ?? d.apiVersion,
    scopes: wordList(env.HL_SCOPES) ?? [...d.scopes],
    appVersionId: nonEmpty(env.HL_APP_VERSION_ID),
    redirectUri: nonEmpty(env.HL_REDIRECT_URI) ?? d.redirectUri,
    stateTtlSeconds: positiveInt(
      "OAUTH_STATE_TTL_SECONDS",
      env.OAUTH_STATE_TTL_SECONDS,
      d.stateTtlSeconds,
      MAX_OAUTH_STATE_TTL_SECONDS,
    ),
    requestTimeoutMs: positiveInt(
      "HL_REQUEST_TIMEOUT_MS",
      env.HL_REQUEST_TIMEOUT_MS,
      d.requestTimeoutMs,
      MAX_HL_REQUEST_TIMEOUT_MS,
    ),
    maxConnectionsPerUser: positiveInt(
      "HL_MAX_CONNECTIONS_PER_USER",
      env.HL_MAX_CONNECTIONS_PER_USER,
      d.maxConnectionsPerUser,
    ),
    tokenRefreshSkewSeconds: positiveInt(
      "HL_TOKEN_REFRESH_SKEW_SECONDS",
      env.HL_TOKEN_REFRESH_SKEW_SECONDS,
      d.tokenRefreshSkewSeconds,
    ),
    refreshLockSeconds: positiveInt(
      "HL_REFRESH_LOCK_SECONDS",
      env.HL_REFRESH_LOCK_SECONDS,
      d.refreshLockSeconds,
    ),
  };
}

function trimSlash(value: string): string {
  return value.replace(/\/+$/, "");
}

/** Splits a space- or comma-separated list; undefined if empty. */
function wordList(value: string | undefined): string[] | undefined {
  const words = (value ?? "").split(/[\s,]+/).filter((w) => w.length > 0);
  return words.length > 0 ? words : undefined;
}

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

/**
 * Parses a positive integer, optionally capped at `max`; a set but invalid
 * value fails at startup.
 */
function positiveInt(
  name: string,
  value: string | undefined,
  fallback: number,
  max?: number,
): number {
  const raw = nonEmpty(value);
  if (raw === undefined) return fallback;
  if (!/^\d+$/.test(raw) || Number(raw) <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  if (max !== undefined && Number(raw) > max) {
    throw new Error(`${name} must be at most ${max}`);
  }
  return Number(raw);
}

/** Splits a comma-separated list, dropping blanks; undefined if empty. */
function originList(value: string | undefined): string[] | undefined {
  const entries = (value ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  return entries.length > 0 ? entries : undefined;
}
