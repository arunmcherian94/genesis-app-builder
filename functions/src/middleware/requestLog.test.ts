import express from "express";
import request from "supertest";
import { describe, expect, it } from "vitest";

import type { Logger } from "../lib/logger.js";
import { requestLog, UNMATCHED_ROUTE } from "./requestLog.js";

type Line = { level: string; message: string; fields: Record<string, unknown> };

function capture() {
  const lines: Line[] = [];
  const fake: Logger = {
    info: (message, fields = {}) => lines.push({ level: "info", message, fields }),
    warn: (message, fields = {}) => lines.push({ level: "warn", message, fields }),
    error: (message, fields = {}) => lines.push({ level: "error", message, fields }),
  };
  return { lines, fake };
}

function setup() {
  const { lines, fake } = capture();
  const app = express();
  app.use(express.json());
  app.use((_req, res, next) => {
    res.locals.requestId = "req-1";
    next();
  });
  app.use(requestLog(fake));
  const router = express.Router();
  router.get("/items/:id", (_req, res) => {
    res.locals.uid = "uid-1";
    res.json({ ok: true });
  });
  app.use("/v1", router);
  app.post("/boom", (_req, res) => res.status(500).json({ error: "x" }));
  return { app, lines };
}

describe("requestLog", () => {
  it("writes exactly one info line with the expected fields", async () => {
    const { app, lines } = setup();
    await request(app).get("/v1/items/42").expect(200);
    expect(lines).toHaveLength(1);
    const { level, message, fields } = lines[0]!;
    expect(level).toBe("info");
    expect(message).toBe("request");
    expect(fields).toMatchObject({
      requestId: "req-1",
      method: "GET",
      route: "/v1/items/:id",
      status: 200,
      uid: "uid-1",
    });
    expect(Number.isInteger(fields.latencyMs)).toBe(true);
  });

  it("logs no query string, headers or body", async () => {
    const { app, lines } = setup();
    await request(app)
      .post("/boom?email=john@example.com")
      .set("Authorization", "Bearer secret-token")
      .send({ phone: "+91 98765 41234" })
      .expect(500);
    expect(lines).toHaveLength(1);
    const text = JSON.stringify(lines[0]);
    expect(text).not.toContain("john@example.com");
    expect(text).not.toContain("secret-token");
    expect(text).not.toContain("98765");
    expect(lines[0]!.fields.route).toBe("/boom");
  });

  it("uses error severity for 500, warn for 4xx, and omits absent ids", async () => {
    const { app, lines } = setup();
    await request(app).post("/boom").expect(500);
    await request(app).get("/nope").expect(404);
    expect(lines.map((l) => l.level)).toEqual(["error", "warn"]);
    expect("uid" in lines[1]!.fields).toBe(false);
  });

  it("logs a fixed marker, never the raw path, when no route matched", async () => {
    const { app, lines } = setup();
    await request(app).get("/users/jane@example.com/secret-id").expect(404);
    expect(lines[0]!.fields.route).toBe(UNMATCHED_ROUTE);
    expect(JSON.stringify(lines[0])).not.toContain("jane@example.com");
  });

  it("logs the spec route template when only the validator matched", async () => {
    const { lines, fake } = capture();
    const app = express();
    app.use(requestLog(fake));
    // Stands in for express-openapi-validator rejecting before any route.
    app.use((req, res) => {
      Object.assign(req, { openapi: { openApiRoute: "/v1/projects/:id" } });
      res.status(401).end();
    });
    await request(app).get("/v1/projects/abc123").expect(401);
    expect(lines[0]!.fields.route).toBe("/v1/projects/:id");
  });
});
