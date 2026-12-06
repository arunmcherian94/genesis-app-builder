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
}

/**
 * Longest run time a 2nd-gen HTTP function can have (platform limit, 3600 s).
 * A larger FUNCTION_TIMEOUT_SECONDS would be rejected at deploy time, so fail
 * at load instead.
 */
export const MAX_FUNCTION_TIMEOUT_SECONDS = 3600;

export const DEFAULTS = {
  region: "asia-south1",
  timeoutSeconds: 540,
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

// --- Spikes (S1 only, removed before merge) ---
// Kept apart from Config so the permanent config and its tests stay untouched.

export interface SpikeConfig {
  /** Total length of the spike stream run, in ms. */
  durationMs: number;
  /** Delay between two streamed tokens, in ms. */
  tokenIntervalMs: number;
  /** Delay between two progress writes to Firestore, in ms. */
  progressIntervalMs: number;
}

export const SPIKE_DEFAULTS: SpikeConfig = {
  durationMs: 30_000,
  tokenIntervalMs: 200,
  progressIntervalMs: 2_000,
};

export function loadSpikeConfig(env: Env = process.env): SpikeConfig {
  return {
    durationMs: positiveInt("SPIKE_DURATION_MS", env.SPIKE_DURATION_MS, SPIKE_DEFAULTS.durationMs),
    tokenIntervalMs: positiveInt(
      "SPIKE_TOKEN_INTERVAL_MS",
      env.SPIKE_TOKEN_INTERVAL_MS,
      SPIKE_DEFAULTS.tokenIntervalMs,
    ),
    progressIntervalMs: positiveInt(
      "SPIKE_PROGRESS_INTERVAL_MS",
      env.SPIKE_PROGRESS_INTERVAL_MS,
      SPIKE_DEFAULTS.progressIntervalMs,
    ),
  };
}
