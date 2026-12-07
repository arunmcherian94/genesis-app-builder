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
      corsAllowedOrigins: [...DEFAULTS.corsAllowedOrigins],
      maxInstances: 10,
      jsonBodyLimitBytes: 102400,
      appBaseUrl: DEFAULTS.appBaseUrl,
      projectsListLimit: 100,
      previewPassTtlSeconds: 3600,
      gateway: DEFAULTS.gateway,
      oauthStartRateLimit: DEFAULTS.oauthStartRateLimit,
      highLevel: { ...DEFAULTS.highLevel, scopes: [...DEFAULTS.highLevel.scopes] },
    });
  });

  it("reads values from the environment", () => {
    const config = loadConfig({
      FUNCTIONS_REGION: "europe-west1",
      FUNCTION_TIMEOUT_SECONDS: "60",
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

  it("rejects an invalid timeout", () => {
    for (const value of ["0", "-5", "1.5", "abc"]) {
      expect(() => loadConfig({ FUNCTION_TIMEOUT_SECONDS: value })).toThrow(
        "FUNCTION_TIMEOUT_SECONDS must be a positive integer",
      );
    }
  });

  it("accepts a timeout at the 3600 s platform maximum", () => {
    expect(loadConfig({ FUNCTION_TIMEOUT_SECONDS: "3600" }).timeoutSeconds).toBe(3600);
    expect(loadConfig({ FUNCTION_TIMEOUT_SECONDS: "1" }).timeoutSeconds).toBe(1);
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
    expect(loadConfig({ JSON_BODY_LIMIT_BYTES: "2048" }).jsonBodyLimitBytes).toBe(2048);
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
