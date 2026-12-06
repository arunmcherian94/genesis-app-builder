import request from "supertest";
import { describe, expect, it } from "vitest";

import { createApp, createOriginMatcher } from "./app.js";
import { DEFAULTS, loadConfig } from "./config.js";

const app = createApp(loadConfig({}));

const HOSTING = "https://genesis-app-builder-989e5.web.app";
const SANDPACK = "https://2-19-8-sandpack.codesandbox.io";

describe("createOriginMatcher", () => {
  const matches = createOriginMatcher(DEFAULTS.corsAllowedOrigins);

  it("matches exact origins", () => {
    expect(matches(HOSTING)).toBe(true);
    expect(matches("https://genesis-app-builder-989e5.firebaseapp.com")).toBe(true);
    expect(matches("http://localhost:5173")).toBe(true);
    expect(matches("http://localhost:5000")).toBe(true);
    expect(matches("http://127.0.0.1:5000")).toBe(true);
  });

  it("matches the Sandpack pattern with one label fragment", () => {
    expect(matches(SANDPACK)).toBe(true);
    expect(matches("https://abc-sandpack.codesandbox.io")).toBe(true);
  });

  it("does not let * cross a dot or match nothing", () => {
    expect(matches("https://x.y-sandpack.codesandbox.io")).toBe(false);
    expect(matches("https://-sandpack.codesandbox.io")).toBe(false);
    expect(matches("https://evil.codesandbox.io")).toBe(false);
    expect(matches("https://codesandbox.io")).toBe(false);
  });

  it("anchors patterns and exact entries at both ends", () => {
    expect(matches("https://2-19-8-sandpack.codesandbox.io.evil.com")).toBe(false);
    expect(matches("http://2-19-8-sandpack.codesandbox.io")).toBe(false);
    expect(matches(`${HOSTING}.evil.com`)).toBe(false);
    expect(matches(`${HOSTING}:8443`)).toBe(false);
    expect(matches("http://localhost:5174")).toBe(false);
  });

  it("treats dots in patterns literally", () => {
    expect(matches("https://2-19-8-sandpackXcodesandbox.io")).toBe(false);
    expect(createOriginMatcher(["https://a.b"])("https://aXb")).toBe(false);
  });

  it("rejects uppercase in the wildcard part", () => {
    expect(matches("https://ABC-sandpack.codesandbox.io")).toBe(false);
  });
});

describe("loadConfig", () => {
  it("uses defaults when the environment is empty", () => {
    expect(loadConfig({})).toEqual({
      region: "asia-south1",
      timeoutSeconds: 540,
      corsAllowedOrigins: [...DEFAULTS.corsAllowedOrigins],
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
    });
  });

  it("treats blank values as unset", () => {
    const config = loadConfig({
      FUNCTIONS_REGION: " ",
      FUNCTION_TIMEOUT_SECONDS: "",
      CORS_ALLOWED_ORIGINS: " , ",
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
});

describe("api", () => {
  it("GET /v1/health returns ok", async () => {
    const res = await request(app).get("/v1/health");
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toMatch(/^application\/json/);
    expect(res.text).toBe('{"status":"ok"}');
  });

  it("CORS allows listed origins", async () => {
    for (const origin of [HOSTING, "http://localhost:5173", SANDPACK]) {
      const res = await request(app).get("/v1/health").set("Origin", origin);
      expect(res.status).toBe(200);
      expect(res.headers["access-control-allow-origin"]).toBe(origin);
      expect(res.headers["vary"]).toMatch(/Origin/);
      expect(res.headers["access-control-allow-credentials"]).toBeUndefined();
    }

    // Preflight from the Sandpack bundler, with a bearer header.
    const preflight = await request(app)
      .options("/v1/health")
      .set("Origin", SANDPACK)
      .set("Access-Control-Request-Method", "GET")
      .set("Access-Control-Request-Headers", "authorization");
    expect(preflight.status).toBe(204);
    expect(preflight.headers["access-control-allow-origin"]).toBe(SANDPACK);
    expect(preflight.headers["access-control-allow-methods"]).toMatch(/GET/);
    expect(preflight.headers["access-control-allow-headers"]).toMatch(/authorization/i);
  });

  it("CORS rejects unlisted origin", async () => {
    for (const origin of [
      "https://evil.example",
      "https://evil.codesandbox.io",
      "https://x.y-sandpack.codesandbox.io",
    ]) {
      // The request still succeeds server-side; without the header the
      // browser refuses to hand the response to the page.
      const res = await request(app).get("/v1/health").set("Origin", origin);
      expect(res.status).toBe(200);
      expect(res.headers["access-control-allow-origin"]).toBeUndefined();

      const preflight = await request(app)
        .options("/v1/health")
        .set("Origin", origin)
        .set("Access-Control-Request-Method", "GET");
      expect(preflight.headers["access-control-allow-origin"]).toBeUndefined();
    }
  });

  it("CORS follows a configured allow-list instead of the defaults", async () => {
    const custom = createApp(
      loadConfig({ CORS_ALLOWED_ORIGINS: "https://only.example" }),
    );
    const allowed = await request(custom).get("/v1/health").set("Origin", "https://only.example");
    expect(allowed.headers["access-control-allow-origin"]).toBe("https://only.example");
    const denied = await request(custom).get("/v1/health").set("Origin", HOSTING);
    expect(denied.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("sends no CORS header when there is no Origin", async () => {
    const res = await request(app).get("/v1/health");
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
  });
});
