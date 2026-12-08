// API chain tests for POST /v1/projects/{projectId}/snapshots/{snapshotId}/restore
// (S8 AC2): supertest on the real app (spec validator, auth, error mapper)
// with a mock ID-token verifier and an in-memory repo that follows the
// Firestore repo's checks (the transaction itself is in snapshots.emulator.test.ts).
import request from "supertest";
import { describe, expect, it } from "vitest";

import { createApp } from "../app.js";
import { loadConfig } from "../config.js";
import type { Logger } from "../lib/logger.js";
import { SaveError } from "../generation/repo.js";
import type { RestoreInput, SnapshotsRepo } from "./repo.js";

const TOKENS: Record<string, string> = { "token-1": "user-1", "token-2": "user-2" };
const url = (snapshotId: string, projectId = "p1") => `/v1/projects/${projectId}/snapshots/${snapshotId}/restore`;

interface Project {
  ownerId: string;
  deleted: boolean;
  passVersion: number;
  /** snapshotId -> format */
  snapshots: Map<string, string>;
}

function memoryRepo() {
  const projects = new Map<string, Project>([
    ["p1", { ownerId: "user-1", deleted: false, passVersion: 3, snapshots: new Map([["s1", "inline-v1"], ["s2", "gzip-v9"]]) }],
  ]);
  /** uid -> the project its generation lock is held for. */
  const locks = new Map<string, string>();
  const calls: RestoreInput[] = [];

  const repo: SnapshotsRepo = {
    async restore(input) {
      calls.push(input);
      const p = projects.get(input.projectId);
      if (!p || p.ownerId !== input.uid || p.deleted) return { ok: false, kind: "project-not-found" };
      if (locks.get(input.uid) === input.projectId) return { ok: false, kind: "generation-in-progress" };
      const format = p.snapshots.get(input.snapshotId);
      if (format === undefined) return { ok: false, kind: "snapshot-not-found" };
      if (format !== "inline-v1") return { ok: false, kind: "unknown-format" };
      p.passVersion += 1;
      p.snapshots.set("s9", "inline-v1");
      return {
        ok: true,
        restored: {
          snapshotId: "s9",
          restoredFrom: input.snapshotId,
          manualSnapshotId: "s8",
          passVersion: p.passVersion,
          fileCount: 4,
          written: 2,
          deleted: 1,
        },
      };
    },
  };
  return { repo, projects, locks, calls };
}

function setup(override?: Partial<SnapshotsRepo>) {
  const mem = memoryRepo();
  if (override) Object.assign(mem.repo, override);
  const lines: string[] = [];
  const push = (level: string) => (message: string, fields?: Record<string, unknown>) => {
    lines.push(`${level} ${message} ${JSON.stringify(fields ?? {})}`);
  };
  const logger: Logger = { info: push("info"), warn: push("warn"), error: push("error") };
  const config = loadConfig({});
  const app = createApp(config, {
    verifyIdToken: async (token) => {
      const uid = TOKENS[token];
      if (uid === undefined) throw new Error("bad token");
      return { uid };
    },
    logger,
    snapshots: { repo: mem.repo },
  });
  const post = (path: string, token = "token-1") => request(app).post(path).set("Authorization", `Bearer ${token}`);
  const snapshotLines = () => lines.filter((l) => l.includes(" snapshots "));
  return { ...mem, config, lines, snapshotLines, post, app };
}

function expectProblem(res: request.Response, status: number, type: string) {
  expect(res.status).toBe(status);
  expect(res.headers["content-type"]).toMatch(/^application\/problem\+json/);
  expect(res.body).toMatchObject({ status, type: expect.stringMatching(new RegExp(`${type}$`)), requestId: expect.any(String) });
}

describe("POST /v1/projects/{projectId}/snapshots/{snapshotId}/restore", () => {
  it("restores and returns the new snapshot", async () => {
    const s = setup();
    const res = await s.post(url("s1"));

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ snapshotId: "s9", restoredFrom: "s1", manualSnapshotId: "s8", passVersion: 4 });
    // The repo gets the caller, the IDs and the gateway-call timeout the S6 save uses.
    expect(s.calls).toEqual([
      { uid: "user-1", projectId: "p1", snapshotId: "s1", requestTimeoutMs: s.config.generation.previewRequestTimeoutMs },
    ]);
    // One log line with the counts.
    const lines = s.snapshotLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^info /);
    expect(lines[0]).toContain('"outcome":"restored"');
    expect(lines[0]).toContain('"snapshotId":"s1"');
    expect(lines[0]).toContain('"newSnapshotId":"s9"');
    expect(lines[0]).toContain('"written":2');
    expect(lines[0]).toContain('"deleted":1');
  });

  it("unknown snapshot is 404", async () => {
    const s = setup();
    const res = await s.post(url("nope"));

    expectProblem(res, 404, "/not-found");
    expect(res.body.detail).toBe("No snapshot with this ID.");
    expect(s.projects.get("p1")?.passVersion).toBe(3);
    expect(s.snapshotLines()[0]).toContain('"outcome":"snapshot-not-found"');
  });

  it("other user's project is 404", async () => {
    const s = setup();
    const foreign = await s.post(url("s1"), "token-2");
    expectProblem(foreign, 404, "/not-found");
    expect(foreign.body.detail).toBe("No project with this ID.");

    // A deleted and a missing project read the same.
    const p1 = s.projects.get("p1");
    if (p1) p1.deleted = true;
    const deleted = await s.post(url("s1"));
    const missing = await s.post(url("s1", "p404"));
    for (const res of [deleted, missing]) {
      expectProblem(res, 404, "/not-found");
      expect(res.body.detail).toBe("No project with this ID.");
    }
    expect(p1?.passVersion).toBe(3);
  });

  it("running generation is 409", async () => {
    const s = setup();
    s.locks.set("user-1", "p1");
    const res = await s.post(url("s1"));

    expectProblem(res, 409, "/generation-in-progress");
    expect(s.projects.get("p1")?.passVersion).toBe(3);
  });

  it("unknown format is 422", async () => {
    const s = setup();
    const res = await s.post(url("s2"));

    expectProblem(res, 422, "about:blank");
    expect(res.body.detail).toBe("This snapshot is stored in a format that cannot be restored.");
    expect(res.body.errors).toBeUndefined();
  });

  it("no token is 401 and a bad snapshot ID is 422, before the repo", async () => {
    const s = setup();
    const noToken = await request(s.app).post(url("s1"));
    expectProblem(noToken, 401, "/unauthenticated");
    const badId = await s.post(url("not-an-id!"));
    expectProblem(badId, 422, "/validation-failed");
    expect(s.calls).toHaveLength(0);
  });

  it("a save error is a plain 500 and is logged with its code", async () => {
    const s = setup({
      restore: async () => {
        throw new SaveError("too-many-writes", "999 writes exceed one commit's limit.");
      },
    });
    const res = await s.post(url("s1"));

    expectProblem(res, 500, "/internal");
    expect(JSON.stringify(res.body)).not.toContain("writes");
    const lines = s.snapshotLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^warn /);
    expect(lines[0]).toContain('"outcome":"too-many-writes"');
  });
});
