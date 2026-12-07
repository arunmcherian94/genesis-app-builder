// API chain tests for PUT /v1/projects/{projectId}/files (S7 AC2): supertest
// on the real app (spec validator, auth, error mapper) with a mock ID-token
// verifier and an in-memory repo that follows the Firestore repo's rules
// (the transaction itself is in files.emulator.test.ts).
import request from "supertest";
import { describe, expect, it } from "vitest";

import { createApp } from "../app.js";
import { loadConfig } from "../config.js";
import type { Logger } from "../lib/logger.js";
import { utf8Bytes, type FilesRepo } from "./repo.js";

const TOKENS: Record<string, string> = { "token-1": "user-1", "token-2": "user-2" };
const NOW = 1_800_000_000_000;
const URL = "/v1/projects/p1/files";
const ENV = { GENERATION_MAX_FILE_BYTES: "100", GENERATION_MAX_PROJECT_BYTES: "200" };

interface Project {
  ownerId: string;
  deleted: boolean;
  hasUnsnapshottedEdits: boolean;
  files: Map<string, { content: string; updatedBy: string }>;
}

function memoryRepo() {
  const projects = new Map<string, Project>([
    [
      "p1",
      {
        ownerId: "user-1",
        deleted: false,
        hasUnsnapshottedEdits: false,
        files: new Map([
          ["src/App.vue", { content: "<template>old</template>", updatedBy: "generation" }],
          ["src/main.ts", { content: "x".repeat(50), updatedBy: "generation" }],
          // Server-owned: not counted against the project cap.
          ["src/lib/highlevel.ts", { content: "y".repeat(500), updatedBy: "generation" }],
        ]),
      },
    ],
  ]);
  /** uid -> the project its generation lock is held for. */
  const locks = new Map<string, string>();

  const repo: FilesRepo = {
    async saveFile({ uid, projectId, path, content, maxProjectBytes }) {
      const p = projects.get(projectId);
      if (!p || p.ownerId !== uid || p.deleted) return { ok: false, kind: "project-not-found" };
      if (locks.get(uid) === projectId) return { ok: false, kind: "generation-in-progress" };
      const file = p.files.get(path);
      if (!file) return { ok: false, kind: "file-not-found" };
      let totalBytes = 0;
      for (const [k, f] of p.files) {
        if (k !== "src/lib/highlevel.ts") totalBytes += utf8Bytes(k === path ? content : f.content);
      }
      if (totalBytes > maxProjectBytes) return { ok: false, kind: "project-too-large", totalBytes };
      Object.assign(file, { content, updatedBy: "user" });
      p.hasUnsnapshottedEdits = true;
      return { ok: true, file: { path, size: utf8Bytes(content), updatedAtMs: NOW } };
    },
  };
  return { repo, projects, locks };
}

function setup() {
  const mem = memoryRepo();
  const lines: string[] = [];
  const push = (level: string) => (message: string, fields?: Record<string, unknown>) => {
    lines.push(`${level} ${message} ${JSON.stringify(fields ?? {})}`);
  };
  const logger: Logger = { info: push("info"), warn: push("warn"), error: push("error") };
  const app = createApp(loadConfig(ENV), {
    verifyIdToken: async (token) => {
      const uid = TOKENS[token];
      if (uid === undefined) throw new Error("bad token");
      return { uid };
    },
    logger,
    files: { repo: mem.repo },
  });
  const put = (body: object, token = "token-1") =>
    request(app).put(URL).set("Authorization", `Bearer ${token}`).send(body);
  return { ...mem, lines, put };
}

function expectProblem(res: request.Response, status: number, type: string) {
  expect(res.status).toBe(status);
  expect(res.headers["content-type"]).toMatch(/^application\/problem\+json/);
  expect(res.body).toMatchObject({ status, type: expect.stringMatching(new RegExp(`/${type}$`)), requestId: expect.any(String) });
}

const errorPaths = (res: request.Response) => (res.body.errors as { path: string }[]).map((e) => e.path);

describe("PUT /v1/projects/{projectId}/files", () => {
  it("saves and flags the project", async () => {
    const s = setup();
    const content = "<template>héllo</template>";
    const res = await s.put({ path: "src/App.vue", content });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ path: "src/App.vue", size: utf8Bytes(content), updatedAt: new Date(NOW).toISOString() });
    // UTF-8 bytes, not characters.
    expect(res.body.size).toBe(content.length + 1);
    const project = s.projects.get("p1");
    expect(project?.hasUnsnapshottedEdits).toBe(true);
    expect(project?.files.get("src/App.vue")).toEqual({ content, updatedBy: "user" });
    // One log line, never the content.
    const fileLines = s.lines.filter((l) => l.includes(" files "));
    expect(fileLines).toHaveLength(1);
    expect(fileLines[0]).toContain('"outcome":"saved"');
    expect(fileLines[0]).not.toContain("héllo");
  });

  it("unknown path is 404", async () => {
    const s = setup();
    const res = await s.put({ path: "src/nope.vue", content: "x" });

    expectProblem(res, 404, "not-found");
    expect(res.body.detail).toBe("No file at this path.");
    expect(s.projects.get("p1")?.hasUnsnapshottedEdits).toBe(false);
  });

  it("invalid path is 422", async () => {
    const s = setup();
    const res = await s.put({ path: "../secrets.ts", content: "x" });

    expectProblem(res, 422, "validation-failed");
    expect(errorPaths(res)).toEqual(["/path"]);
    expect(res.body.errors[0].message).toBe('The path contains "." or "..".');
  });

  it("server-owned path is 422", async () => {
    const s = setup();
    for (const path of ["src/lib/highlevel.ts", "app.manifest.json"]) {
      const res = await s.put({ path, content: "x" });
      expectProblem(res, 422, "validation-failed");
      expect(errorPaths(res)).toEqual(["/path"]);
    }
    expect(s.projects.get("p1")?.files.get("src/lib/highlevel.ts")?.updatedBy).toBe("generation");
  });

  it("reserved path is 422", async () => {
    const s = setup();
    const res = await s.put({ path: "src/lib/genesisRuntime.ts", content: "x" });

    expectProblem(res, 422, "validation-failed");
    expect(errorPaths(res)).toEqual(["/path"]);
  });

  it("over the file cap is 422", async () => {
    const s = setup();
    // 51 two-byte characters: 102 bytes against a 100-byte cap (only 51 characters).
    const res = await s.put({ path: "src/App.vue", content: "é".repeat(51) });

    expectProblem(res, 422, "validation-failed");
    expect(errorPaths(res)).toEqual(["/content"]);
    // Exactly at the cap is fine.
    expect((await s.put({ path: "src/App.vue", content: "é".repeat(50) })).status).toBe(200);
  });

  it("over the project cap is 422", async () => {
    const s = setup();
    // 100 + main.ts's 50 = 150 fits; the server-owned 500 bytes don't count.
    expect((await s.put({ path: "src/App.vue", content: "a".repeat(100) })).status).toBe(200);
    s.projects.get("p1")?.files.set("src/Other.vue", { content: "b".repeat(60), updatedBy: "generation" });
    // 100 + 50 + 60 = 210 > 200.
    const res = await s.put({ path: "src/App.vue", content: "a".repeat(100) });

    expectProblem(res, 422, "validation-failed");
    expect(errorPaths(res)).toEqual(["/content"]);
    expect(res.body.errors[0].message).toContain("210");
  });

  it("running generation is 409", async () => {
    const s = setup();
    s.locks.set("user-1", "p1");
    const res = await s.put({ path: "src/App.vue", content: "x" });

    expectProblem(res, 409, "generation-in-progress");
    expect(s.projects.get("p1")?.hasUnsnapshottedEdits).toBe(false);
  });

  it("other user's project is 404", async () => {
    const s = setup();
    const res = await s.put({ path: "src/App.vue", content: "x" }, "token-2");

    expectProblem(res, 404, "not-found");
    expect(res.body.detail).toBe("No project with this ID.");
    expect(s.projects.get("p1")?.files.get("src/App.vue")?.updatedBy).toBe("generation");
  });

  it("deleted project is 404", async () => {
    const s = setup();
    const project = s.projects.get("p1");
    if (project) project.deleted = true;
    const res = await s.put({ path: "src/App.vue", content: "x" });

    expectProblem(res, 404, "not-found");
    expect(res.body.detail).toBe("No project with this ID.");
  });

  it("off-spec body is 422 from the validator", async () => {
    const s = setup();
    const res = await s.put({ path: "src/App.vue", content: "x", extra: 1 });

    expectProblem(res, 422, "validation-failed");
  });

  it("bad token is 401", async () => {
    const s = setup();
    const res = await s.put({ path: "src/App.vue", content: "x" }, "not-a-token");

    expectProblem(res, 401, "unauthenticated");
  });
});
