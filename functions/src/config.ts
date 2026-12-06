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

export const DEFAULTS = {
  region: "asia-south1",
  timeoutSeconds: 540,
  // Deliberate low cap for now (D34): bounds the cost of a flood; during one,
  // real users may see slow or failed requests.
  maxInstances: 10,
  // Express's own default (100 KiB); raise when an endpoint needs more.
  jsonBodyLimitBytes: 100 * 1024,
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
  };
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
