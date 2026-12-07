import { describe, expect, it } from "vitest";

import {
  DEFAULTS,
  MAX_FUNCTION_INSTANCES,
  MAX_JSON_BODY_LIMIT_BYTES,
  MAX_PROJECTS_LIST_LIMIT,
  loadConfig,
} from "./config.js";

describe("loadConfig", () => {
  it("uses defaults when the environment is empty", () => {
    expect(loadConfig({})).toEqual({
      region: "asia-south1",
      timeoutSeconds: 540,
      memory: "512MiB",
      corsAllowedOrigins: [...DEFAULTS.corsAllowedOrigins],
      maxInstances: 10,
      jsonBodyLimitBytes: 102400,
      appBaseUrl: DEFAULTS.appBaseUrl,
      projectsListLimit: 100,
      previewPassTtlSeconds: 3600,
      gateway: DEFAULTS.gateway,
      oauthStartRateLimit: DEFAULTS.oauthStartRateLimit,
      generation: DEFAULTS.generation,
      highLevel: { ...DEFAULTS.highLevel, scopes: [...DEFAULTS.highLevel.scopes] },
    });
  });

  it("reads values from the environment", () => {
    const config = loadConfig({
      FUNCTIONS_REGION: "europe-west1",
      FUNCTION_TIMEOUT_SECONDS: "60",
      GENERATION_TIMEOUT_MS: "20000",
      GENERATION_GENERATE_TIMEOUT_MS: "10000",
      GENERATION_LOCK_TTL_SECONDS: "60",
      CORS_ALLOWED_ORIGINS: " https://a.example , ,https://*-b.example ",
    });
    expect(config).toMatchObject({
      region: "europe-west1",
      timeoutSeconds: 60,
      corsAllowedOrigins: ["https://a.example", "https://*-b.example"],
      maxInstances: 10,
      jsonBodyLimitBytes: 102400,
    });
  });

  it("reads the HighLevel settings and trims trailing slashes", () => {
    const config = loadConfig({
      APP_BASE_URL: "http://localhost:5173/",
      HL_API_BASE_URL: "https://hl.example/",
      HL_SCOPES: "contacts.readonly, locations.readonly  calendars.readonly",
      HL_REDIRECT_URI: "http://localhost:5000/v1/oauth/callback",
      OAUTH_STATE_TTL_SECONDS: "120",
      HL_MAX_CONNECTIONS_PER_USER: "3",
      HL_API_VERSION: "2021-07-28",
    });
    expect(config.appBaseUrl).toBe("http://localhost:5173");
    expect(config.highLevel).toMatchObject({
      apiBaseUrl: "https://hl.example",
      scopes: ["contacts.readonly", "locations.readonly", "calendars.readonly"],
      redirectUri: "http://localhost:5000/v1/oauth/callback",
      stateTtlSeconds: 120,
      maxConnectionsPerUser: 3,
      apiVersion: "2021-07-28",
    });
    expect(loadConfig({}).highLevel.apiVersion).toBe("v3");
  });

  it("bounds the OAuth state lifetime and HighLevel timeout", () => {
    expect(() => loadConfig({ OAUTH_STATE_TTL_SECONDS: "3601" })).toThrow(
      "OAUTH_STATE_TTL_SECONDS must be at most 3600",
    );
    expect(() => loadConfig({ HL_REQUEST_TIMEOUT_MS: "60001" })).toThrow(
      "HL_REQUEST_TIMEOUT_MS must be at most 60000",
    );
  });

  it("requires the refresh lock to outlast twice the HighLevel timeout", () => {
    // Defaults: 30 s lock > 2 × 10 s.
    expect(() => loadConfig({})).not.toThrow();
    // Exactly twice is not enough; just over is.
    expect(() => loadConfig({ HL_REFRESH_LOCK_SECONDS: "20" })).toThrow(
      /HL_REFRESH_LOCK_SECONDS \(20\) must be longer than twice HL_REQUEST_TIMEOUT_MS/,
    );
    expect(loadConfig({ HL_REFRESH_LOCK_SECONDS: "21" }).highLevel.refreshLockSeconds).toBe(21);
    // A longer timeout raises the floor.
    expect(() => loadConfig({ HL_REQUEST_TIMEOUT_MS: "20000" })).toThrow(/HL_REFRESH_LOCK_SECONDS/);
    expect(() =>
      loadConfig({ HL_REQUEST_TIMEOUT_MS: "20000", HL_REFRESH_LOCK_SECONDS: "41" }),
    ).not.toThrow();
  });

  it("defaults memory to 512MiB and rejects unknown sizes", () => {
    expect(loadConfig({}).memory).toBe("512MiB");
    expect(loadConfig({ FUNCTION_MEMORY: "1GiB" }).memory).toBe("1GiB");
    expect(() => loadConfig({ FUNCTION_MEMORY: "500MiB" })).toThrow("FUNCTION_MEMORY must be one of");
  });

  it("treats blank values as unset", () => {
    const config = loadConfig({
      FUNCTIONS_REGION: " ",
      FUNCTION_TIMEOUT_SECONDS: "",
      CORS_ALLOWED_ORIGINS: " , ",
      FUNCTION_MAX_INSTANCES: " ",
      JSON_BODY_LIMIT_BYTES: "",
    });
    expect(config).toEqual(loadConfig({}));
  });

  it("requires the generation run plus the save margin to fit in the function timeout", () => {
    expect(() => loadConfig({ FUNCTION_TIMEOUT_SECONDS: "300" })).toThrow("GENERATION_TIMEOUT_MS");
    expect(() =>
      loadConfig({ FUNCTION_TIMEOUT_SECONDS: "390", GENERATION_LOCK_TTL_SECONDS: "600" }),
    ).toThrow("GENERATION_TIMEOUT_MS");
    expect(() =>
      loadConfig({ FUNCTION_TIMEOUT_SECONDS: "391", GENERATION_LOCK_TTL_SECONDS: "600" }),
    ).not.toThrow();
  });

  it("requires the generation lock to outlive the function timeout", () => {
    expect(() => loadConfig({ GENERATION_LOCK_TTL_SECONDS: "539" })).toThrow("GENERATION_LOCK_TTL_SECONDS");
    expect(() => loadConfig({ GENERATION_LOCK_TTL_SECONDS: "540" })).not.toThrow();
  });

  it("requires the JSON body limit to fit a file at the size cap", () => {
    expect(() => loadConfig({ JSON_BODY_LIMIT_BYTES: "79999" })).toThrow("JSON_BODY_LIMIT_BYTES");
    expect(() => loadConfig({ JSON_BODY_LIMIT_BYTES: "80000" })).not.toThrow();
    expect(() => loadConfig({})).not.toThrow();
  });

  it("rejects an invalid timeout", () => {
    for (const value of ["0", "-5", "1.5", "abc"]) {
      expect(() => loadConfig({ FUNCTION_TIMEOUT_SECONDS: value })).toThrow(
        "FUNCTION_TIMEOUT_SECONDS must be a positive integer",
      );
    }
  });

  it("accepts a timeout at the 3600 s platform maximum", () => {
    expect(loadConfig({ FUNCTION_TIMEOUT_SECONDS: "3600", GENERATION_LOCK_TTL_SECONDS: "3600" }).timeoutSeconds).toBe(3600);
    const small = {
      GENERATION_TIMEOUT_MS: "1",
      GENERATION_GENERATE_TIMEOUT_MS: "1",
    };
    expect(loadConfig({ ...small, FUNCTION_TIMEOUT_SECONDS: "31" }).timeoutSeconds).toBe(31);
  });

  it("rejects a timeout above the 3600 s platform maximum", () => {
    expect(() => loadConfig({ FUNCTION_TIMEOUT_SECONDS: "3601" })).toThrow(
      "FUNCTION_TIMEOUT_SECONDS must be at most 3600",
    );
    expect(() => loadConfig({ FUNCTION_TIMEOUT_SECONDS: "86400" })).toThrow(
      "FUNCTION_TIMEOUT_SECONDS must be at most 3600",
    );
  });

  it("max instances default and bounds", () => {
    expect(loadConfig({}).maxInstances).toBe(10);
    expect(loadConfig({ FUNCTION_MAX_INSTANCES: "1" }).maxInstances).toBe(1);
    expect(loadConfig({ FUNCTION_MAX_INSTANCES: "100" }).maxInstances).toBe(MAX_FUNCTION_INSTANCES);
    for (const value of ["0", "-1", "2.5", "ten"]) {
      expect(() => loadConfig({ FUNCTION_MAX_INSTANCES: value })).toThrow(
        "FUNCTION_MAX_INSTANCES must be a positive integer",
      );
    }
    expect(() => loadConfig({ FUNCTION_MAX_INSTANCES: "101" })).toThrow(
      "FUNCTION_MAX_INSTANCES must be at most 100",
    );
  });

  it("json body limit default and bounds", () => {
    expect(loadConfig({}).jsonBodyLimitBytes).toBe(100 * 1024);
    expect(loadConfig({ JSON_BODY_LIMIT_BYTES: "2048", GENERATION_MAX_FILE_BYTES: "1024" }).jsonBodyLimitBytes).toBe(2048);
    expect(() => loadConfig({ JSON_BODY_LIMIT_BYTES: "0" })).toThrow(
      "JSON_BODY_LIMIT_BYTES must be a positive integer",
    );
    expect(() =>
      loadConfig({ JSON_BODY_LIMIT_BYTES: String(MAX_JSON_BODY_LIMIT_BYTES + 1) }),
    ).toThrow(`JSON_BODY_LIMIT_BYTES must be at most ${MAX_JSON_BODY_LIMIT_BYTES}`);
  });

  it("projects list limit default and bounds", () => {
    expect(loadConfig({}).projectsListLimit).toBe(100);
    expect(loadConfig({ PROJECTS_LIST_LIMIT: " " }).projectsListLimit).toBe(100);
    expect(loadConfig({ PROJECTS_LIST_LIMIT: "1" }).projectsListLimit).toBe(1);
    expect(loadConfig({ PROJECTS_LIST_LIMIT: String(MAX_PROJECTS_LIST_LIMIT) }).projectsListLimit).toBe(
      MAX_PROJECTS_LIST_LIMIT,
    );
    for (const value of ["0", "-1", "2.5", "many"]) {
      expect(() => loadConfig({ PROJECTS_LIST_LIMIT: value })).toThrow(
        "PROJECTS_LIST_LIMIT must be a positive integer",
      );
    }
    expect(() => loadConfig({ PROJECTS_LIST_LIMIT: String(MAX_PROJECTS_LIST_LIMIT + 1) })).toThrow(
      `PROJECTS_LIST_LIMIT must be at most ${MAX_PROJECTS_LIST_LIMIT}`,
    );
  });

  it("preview pass lifetime defaults to an hour and is capped there", () => {
    expect(loadConfig({ PREVIEW_PASS_TTL_SECONDS: "600" }).previewPassTtlSeconds).toBe(600);
    expect(() => loadConfig({ PREVIEW_PASS_TTL_SECONDS: "3601" })).toThrow(/at most 3600/);
  });

  it("reads the gateway and rate limit settings, with bounds", () => {
    const config = loadConfig({
      GATEWAY_RATE_LIMIT_PER_MINUTE: "3",
      GATEWAY_RATE_LIMIT_BURST: "2",
      GATEWAY_DEADLINE_MS: "5000",
      HL_READ_RETRY_MAX_ATTEMPTS: "2",
      HL_READ_RETRY_BASE_DELAY_MS: "100",
      HL_READ_RETRY_MAX_DELAY_MS: "800",
      BREAKER_FAILURE_THRESHOLD: "4",
      BREAKER_COOLDOWN_SECONDS: "10",
      OAUTH_START_RATE_LIMIT_PER_MINUTE: "6",
      OAUTH_START_RATE_LIMIT_BURST: "1",
    });
    expect(config.gateway).toEqual({
      rateLimit: { perMinute: 3, burst: 2 },
      deadlineMs: 5000,
      readRetryMaxAttempts: 2,
      readRetryBaseDelayMs: 100,
      readRetryMaxDelayMs: 800,
      breakerFailureThreshold: 4,
      breakerCooldownSeconds: 10,
    });
    expect(config.oauthStartRateLimit).toEqual({ perMinute: 6, burst: 1 });
    expect(() => loadConfig({ GATEWAY_DEADLINE_MS: "30001" })).toThrow(/at most 30000/);
    expect(() => loadConfig({ HL_READ_RETRY_MAX_ATTEMPTS: "6" })).toThrow(/at most 5/);
    expect(() => loadConfig({ GATEWAY_RATE_LIMIT_BURST: "0" })).toThrow(/positive integer/);
    expect(() => loadConfig({ HL_READ_RETRY_MAX_DELAY_MS: "30001" })).toThrow(/at most 30000/);
  });
});

describe("loadConfig generation group", () => {
  it("has the documented defaults", () => {
    const g = loadConfig({}).generation;
    expect(g).toMatchObject({
      modelGenerate: "claude-sonnet-5-5",
      effort: "high",
      promptMaxChars: 4000,
      maxRepairs: 2,
      maxLlmCalls: 3,
      costCeilingUsd: 0.75,
      timeoutMs: 360_000,
      dailySpendCapUsd: 5,
      lockTtlSeconds: 600,
      maxProjectBytes: 150_000,
      previewRequestTimeoutMs: 35_000,
      llmStartRetries: 2,
    });
    expect(g.prices["claude-haiku-5-5"]).toEqual({ input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 });
  });

  it("reads overrides, including decimals and zero repairs", () => {
    const g = loadConfig({
      GENERATION_MODEL_GENERATE: "claude-haiku-5-5",
      GENERATION_MODEL_REPAIR: "claude-haiku-5-5",
      GENERATION_COST_CEILING_USD: "0.05",
      GENERATION_MAX_REPAIRS: "0",
      GENERATION_EFFORT: "low",
    }).generation;
    expect(g).toMatchObject({
      modelGenerate: "claude-haiku-5-5",
      modelRepair: "claude-haiku-5-5",
      costCeilingUsd: 0.05,
      maxRepairs: 0,
      effort: "low",
    });
  });

  it("rejects bad values", () => {
    expect(() => loadConfig({ GENERATION_COST_CEILING_USD: "-1" })).toThrow(/GENERATION_COST_CEILING_USD/);
    expect(() => loadConfig({ GENERATION_EFFORT: "max" })).toThrow(/GENERATION_EFFORT/);
    expect(() => loadConfig({ GENERATION_MODEL_GENERATE: "unpriced-model" })).toThrow(/price/);
    expect(() => loadConfig({ GENERATION_GENERATE_TIMEOUT_MS: "400000" })).toThrow(/must not exceed/);
    expect(() => loadConfig({ GENERATION_TIMEOUT_MS: "999999999" })).toThrow(/at most/);
    expect(() => loadConfig({ GENERATION_PREVIEW_REQUEST_TIMEOUT_MS: "60001" })).toThrow(/at most 60000/);
    expect(() => loadConfig({ GENERATION_LLM_START_RETRIES: "6" })).toThrow(/GENERATION_LLM_START_RETRIES must be at most 5/);
    expect(loadConfig({ GENERATION_LLM_START_RETRIES: "0" }).generation.llmStartRetries).toBe(0);
  });

  it("preview request timeout must outlast the gateway deadline", () => {
    expect(loadConfig({ GENERATION_PREVIEW_REQUEST_TIMEOUT_MS: "12000" }).generation.previewRequestTimeoutMs).toBe(12_000);
    expect(() => loadConfig({ GENERATION_PREVIEW_REQUEST_TIMEOUT_MS: "10000" })).toThrow(
      /GENERATION_PREVIEW_REQUEST_TIMEOUT_MS \(10000\) must be longer than GATEWAY_DEADLINE_MS \(10000\)/,
    );
    expect(() =>
      loadConfig({ GATEWAY_DEADLINE_MS: "30000", GENERATION_PREVIEW_REQUEST_TIMEOUT_MS: "30000" }),
    ).toThrow(/must be longer than GATEWAY_DEADLINE_MS/);
  });
});
