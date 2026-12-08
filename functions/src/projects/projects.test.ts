// API chain tests for /v1/projects: supertest on the real app (spec
// validator, auth, error mapper) with a mock ID-token verifier and an
// in-memory repo that follows the Firestore repo's rules (no emulator).
import request from "supertest";
import { describe, expect, it } from "vitest";

import { createApp } from "../app.js";
import { loadConfig } from "../config.js";
import type { Logger } from "../lib/logger.js";
import { LOCATION_NOT_CONNECTED, type ProjectRecord, type ProjectsRepo } from "./repo.js";

const TOKENS: Record<string, string> = { "token-1": "user-1", "token-2": "user-2" };
const NOW = 1_800_000_000_000;
const NOW_ISO = new Date(NOW).toISOString();

interface Stored extends ProjectRecord {
  ownerId: string;
  deletedAtMs: number | null;
}

/** In-memory repo with the same rules as the Firestore one. */
function memoryRepo() {
  /** `${uid}/${locationId}` -> status */
  const locations = new Map<string, string>([
    ["user-1/loc1", "connected"],
    ["user-1/locStale", "needs_reconnect"],
    ["user-2/loc2", "connected"],
    ["user-1/loc-1_a", "connected"],
  ]);
  const projects = new Map<string, Stored>();
  let seq = 0;
  const ownedLive = (uid: string, id: string) => {
    const p = projects.get(id);
    return p && p.ownerId === uid && p.deletedAtMs === null ? p : undefined;
  };
  const record = (p: Stored): ProjectRecord => {
    const { ownerId, deletedAtMs, ...rest } = p;
    void ownerId;
    void deletedAtMs;
    return rest;
  };

  const repo: ProjectsRepo = {
    async create(input, nowMs) {
      if (locations.get(`${input.uid}/${input.locationId}`) !== "connected") return LOCATION_NOT_CONNECTED;
      seq += 1;
      const stored: Stored = {
        id: `p${seq}`,
        ownerId: input.uid,
        name: input.name,
        description: input.description,
        locationId: input.locationId,
        passVersion: 1,
        latestSnapshotId: null,
        manifestFunctions: null,
        hasUnsnapshottedEdits: false,
        schemaVersion: 1,
        createdAtMs: nowMs,
        updatedAtMs: nowMs,
        deletedAtMs: null,
      };
      projects.set(stored.id, stored);
      return record(stored);
    },
    async list(uid, limit) {
      return [...projects.values()]
        .filter((p) => p.ownerId === uid && p.deletedAtMs === null)
        .sort((a, b) => b.createdAtMs - a.createdAtMs)
        .slice(0, limit)
        .map(record);
    },
    async get(uid, id) {
      const p = ownedLive(uid, id);
      return p ? record(p) : null;
    },
    async update(uid, id, changes, nowMs) {
      const p = ownedLive(uid, id);
      if (!p) return null;
      Object.assign(p, changes, { updatedAtMs: nowMs });
      return record(p);
    },
    async softDelete(uid, id, nowMs) {
      const p = ownedLive(uid, id);
      if (!p) return false;
      p.deletedAtMs = nowMs;
      p.updatedAtMs = nowMs;
      return true;
    },
  };
  return { repo, projects };
}

function captureLogger() {
  const lines: string[] = [];
  const push = (level: string) => (message: string, fields?: Record<string, unknown>) => {
    lines.push(`${level} ${message} ${JSON.stringify(fields ?? {})}`);
  };
  const logger: Logger = { info: push("info"), warn: push("warn"), error: push("error") };
  return { logger, lines };
}

function setup(env: Record<string, string> = {}) {
  const mem = memoryRepo();
  const { logger, lines } = captureLogger();
  let now = NOW;
  const app = createApp(loadConfig(env), {
    verifyIdToken: async (token) => {
      const uid = TOKENS[token];
      if (uid === undefined) throw new Error("bad token");
      return { uid };
    },
    logger,
    projects: { repo: mem.repo, now: () => now },
  });
  const as = (token: string) => ({
    post: (path: string, body: object) => request(app).post(path).set("Authorization", `Bearer ${token}`).send(body),
    get: (path: string) => request(app).get(path).set("Authorization", `Bearer ${token}`),
    patch: (path: string, body: object) =>
      request(app).patch(path).set("Authorization", `Bearer ${token}`).send(body),
    delete: (path: string) => request(app).delete(path).set("Authorization", `Bearer ${token}`),
  });
  return { app, lines, ...mem, user1: as("token-1"), user2: as("token-2"), tick: (ms: number) => (now += ms) };
}

type Setup = ReturnType<typeof setup>;

async function create(s: Setup, body: object = { name: "Contact dashboard", locationId: "loc1" }) {
  const res = await s.user1.post("/v1/projects", body);
  expect(res.status).toBe(201);
  return res.body as { id: string; name: string };
}

function expectProblem(res: request.Response, status: number) {
  expect(res.status).toBe(status);
  expect(res.headers["content-type"]).toMatch(/^application\/problem\+json/);
  expect(res.body).toMatchObject({ status, requestId: expect.any(String) });
}

function errorPaths(res: request.Response): string[] {
  return (res.body.errors as { path: string }[]).map((e) => e.path);
}

describe("POST /v1/projects", () => {
  it("create stores the project", async () => {
    const s = setup();
    const res = await s.user1.post("/v1/projects", { name: "Contact dashboard", locationId: "loc1" });

    expect(res.status).toBe(201);
    expect(res.body).toEqual({
      id: "p1",
      name: "Contact dashboard",
      description: "",
      locationId: "loc1",
      passVersion: 1,
      latestSnapshotId: null,
      schemaVersion: 1,
      createdAt: NOW_ISO,
      updatedAt: NOW_ISO,
    });
    expect(res.headers.location).toBe("projects/p1");
    // Resolves against the request URL, prefix included.
    expect(new URL(res.headers.location as string, "https://fn.test/api/v1/projects").href).toBe(
      "https://fn.test/api/v1/projects/p1",
    );
    expect(s.projects.get("p1")).toMatchObject({ ownerId: "user-1", deletedAtMs: null });
    // The name is user content: never logged.
    expect(s.lines.join("\n")).not.toContain("Contact dashboard");
  });

  it("name is stored trimmed", async () => {
    const s = setup();
    const res = await s.user1.post("/v1/projects", {
      name: "  Contact dashboard  ",
      description: "Search and appointments",
      locationId: "loc1",
    });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ name: "Contact dashboard", description: "Search and appointments" });
    expect(s.projects.get("p1")?.name).toBe("Contact dashboard");
  });

  it("create rejects an unknown sub-account", async () => {
    const s = setup();
    // loc2 exists, but it is user-2's.
    for (const locationId of ["nope", "loc2"]) {
      const res = await s.user1.post("/v1/projects", { name: "X", locationId });
      expectProblem(res, 422);
      expect(errorPaths(res)).toEqual(["/locationId"]);
    }
    expect(s.projects.size).toBe(0);
  });

  it("create accepts _ and - in locationId and rejects one over 64 characters or reserved", async () => {
    const s = setup();
    const ok = await s.user1.post("/v1/projects", { name: "X", locationId: "loc-1_a" });
    expect(ok.status).toBe(201);
    for (const locationId of ["a".repeat(65), "__x__"]) {
      // Over the length, or an ID Firestore reserves (would be a 500 from Firestore otherwise).
      const res = await s.user1.post("/v1/projects", { name: "X", locationId });
      expectProblem(res, 422);
      expect(errorPaths(res)).toEqual(["/locationId"]);
    }
    expect(s.projects.size).toBe(1);
  });

  it("create rejects a needs-reconnect sub-account", async () => {
    const s = setup();
    const res = await s.user1.post("/v1/projects", { name: "X", locationId: "locStale" });
    expectProblem(res, 422);
    expect(res.body.type).toMatch(/validation-failed$/);
    expect(errorPaths(res)).toEqual(["/locationId"]);
    expect(s.projects.size).toBe(0);
  });

  it("create rejects a blank name", async () => {
    const s = setup();
    for (const name of ["", "   ", "x".repeat(81)]) {
      const res = await s.user1.post("/v1/projects", { name, locationId: "loc1" });
      expectProblem(res, 422);
      expect(errorPaths(res)).toContain("/name");
    }
    expect(s.projects.size).toBe(0);
  });
});

describe("contract edges", () => {
  it("needs a token", async () => {
    const s = setup();
    const calls = [
      request(s.app).post("/v1/projects").send({ name: "X", locationId: "loc1" }),
      request(s.app).get("/v1/projects"),
      request(s.app).get("/v1/projects/p1"),
      request(s.app).patch("/v1/projects/p1").send({ name: "Y" }),
      request(s.app).delete("/v1/projects/p1").set("Authorization", "Bearer wrong"),
    ];
    for (const res of await Promise.all(calls)) expectProblem(res, 401);
    expect(s.projects.size).toBe(0);
  });

  it("PATCH rejects locationId", async () => {
    const s = setup();
    const { id } = await create(s);
    const cases: [object, string][] = [
      [{ locationId: "loc2" }, "/locationId"],
      [{ name: "Y", ownerId: "user-2" }, "/ownerId"],
      [{ name: "Y", deletedAt: null }, "/deletedAt"],
    ];
    for (const [body, path] of cases) {
      const res = await s.user1.patch(`/v1/projects/${id}`, body);
      expectProblem(res, 422);
      expect(errorPaths(res)).toEqual([path]);
    }
    expect(s.projects.get(id)).toMatchObject({ name: "Contact dashboard", locationId: "loc1", ownerId: "user-1" });
  });

  it("PATCH rejects an empty body", async () => {
    const s = setup();
    const { id } = await create(s);
    const res = await s.user1.patch(`/v1/projects/${id}`, {});
    expectProblem(res, 422);
    expect(errorPaths(res)).toEqual(["/"]);
  });

  it("PATCH rejects a blank or too-long name and a too-long description", async () => {
    const s = setup();
    const { id } = await create(s);
    const bad: [Record<string, string>, string][] = [
      [{ name: "   " }, "/name"],
      [{ name: "x".repeat(81) }, "/name"],
      [{ description: "x".repeat(501) }, "/description"],
    ];
    for (const [body, path] of bad) {
      const res = await s.user1.patch(`/v1/projects/${id}`, body);
      expectProblem(res, 422);
      expect(errorPaths(res)).toContain(path);
    }
  });
});

describe("read, rename, delete", () => {
  it("list returns own projects", async () => {
    const s = setup();
    const first = await create(s, { name: "First", locationId: "loc1" });
    s.tick(1000);
    const second = await create(s, { name: "Second", locationId: "loc1" });
    s.tick(1000);
    const gone = await create(s, { name: "Gone", locationId: "loc1" });
    expect((await s.user1.delete(`/v1/projects/${gone.id}`)).status).toBe(204);
    expect((await s.user2.post("/v1/projects", { name: "Theirs", locationId: "loc2" })).status).toBe(201);

    const res = await s.user1.get("/v1/projects");
    expect(res.status).toBe(200);
    expect((res.body.items as { id: string }[]).map((p) => p.id)).toEqual([second.id, first.id]);
  });

  it("list is capped at PROJECTS_LIST_LIMIT", async () => {
    const s = setup({ PROJECTS_LIST_LIMIT: "2" });
    for (let i = 0; i < 3; i++) {
      await create(s);
      s.tick(1000);
    }
    const res = await s.user1.get("/v1/projects");
    expect((res.body.items as { id: string }[]).map((p) => p.id)).toEqual(["p3", "p2"]);
  });

  it("other user's project is 404", async () => {
    const s = setup();
    const { id } = await create(s);
    const missing = await s.user2.get("/v1/projects/doesNotExist");
    expectProblem(missing, 404);

    const responses = [
      await s.user2.get(`/v1/projects/${id}`),
      await s.user2.patch(`/v1/projects/${id}`, { name: "Mine now" }),
      await s.user2.delete(`/v1/projects/${id}`),
    ];
    for (const res of responses) {
      expectProblem(res, 404);
      // Identical to a missing project, apart from the path and request id.
      expect({ title: res.body.title, detail: res.body.detail, type: res.body.type }).toEqual({
        title: missing.body.title,
        detail: missing.body.detail,
        type: missing.body.type,
      });
    }
    expect(s.projects.get(id)).toMatchObject({ name: "Contact dashboard", deletedAtMs: null });
  });

  it("rename", async () => {
    const s = setup();
    const { id } = await create(s, { name: "Old", description: "Keep me", locationId: "loc1" });
    s.tick(5000);
    const res = await s.user1.patch(`/v1/projects/${id}`, { name: "  New name " });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      id,
      name: "New name",
      description: "Keep me",
      locationId: "loc1",
      createdAt: NOW_ISO,
      updatedAt: new Date(NOW + 5000).toISOString(),
    });
    expect((await s.user1.get(`/v1/projects/${id}`)).body).toEqual(res.body);

    const described = await s.user1.patch(`/v1/projects/${id}`, { description: "" });
    expect(described.body).toMatchObject({ name: "New name", description: "" });
  });

  it("delete soft-deletes", async () => {
    const s = setup();
    const { id } = await create(s);
    s.tick(7000);
    const res = await s.user1.delete(`/v1/projects/${id}`);
    expect(res.status).toBe(204);
    expect(res.text).toBe("");
    // The document is kept, marked deleted.
    expect(s.projects.get(id)).toMatchObject({ deletedAtMs: NOW + 7000, updatedAtMs: NOW + 7000 });
  });

  it("deleted project is 404", async () => {
    const s = setup();
    const { id } = await create(s);
    expect((await s.user1.delete(`/v1/projects/${id}`)).status).toBe(204);

    expectProblem(await s.user1.get(`/v1/projects/${id}`), 404);
    expectProblem(await s.user1.patch(`/v1/projects/${id}`, { name: "Back" }), 404);
    // A second delete is a 404, not another 204 (S4 note b).
    expectProblem(await s.user1.delete(`/v1/projects/${id}`), 404);
    expect(s.projects.get(id)?.name).toBe("Contact dashboard");
  });
});
