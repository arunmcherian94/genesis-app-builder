import { describe, expect, it } from "vitest";

import {
  DEFAULTS,
  MAX_FUNCTION_INSTANCES,
  loadConfig,
} from "./config.js";

describe("loadConfig", () => {
  it("uses defaults when the environment is empty", () => {
    expect(loadConfig({})).toEqual({
      region: "asia-south1",
      timeoutSeconds: 540,
      corsAllowedOrigins: [...DEFAULTS.corsAllowedOrigins],
      maxInstances: 10,
    });
  });

  it("reads values from the environment", () => {
    const config = loadConfig({
      FUNCTIONS_REGION: "europe-west1",
      FUNCTION_TIMEOUT_SECONDS: "60",
      CORS_ALLOWED_ORIGINS: " https://a.example , ,https://*-b.example ",
    });
    expect(config).toEqual({
      region: "europe-west1",
      timeoutSeconds: 60,
      corsAllowedOrigins: ["https://a.example", "https://*-b.example"],
      maxInstances: 10,
    });
  });

  it("treats blank values as unset", () => {
    const config = loadConfig({
      FUNCTIONS_REGION: " ",
      FUNCTION_TIMEOUT_SECONDS: "",
      CORS_ALLOWED_ORIGINS: " , ",
      FUNCTION_MAX_INSTANCES: " ",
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

});
