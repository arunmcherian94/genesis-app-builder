// The run record and the save batch against the Firestore emulator (S6 AC9, AC10).
// Run: `npm run test:rules`.
import { randomUUID } from "node:crypto";

import { deleteApp, initializeApp, type App } from "firebase-admin/app";
import { getFirestore, Timestamp, type Firestore } from "firebase-admin/firestore";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { encodePath } from "../lib/paths.js";
import type { BudgetSnapshot } from "./budget.js";
import { EMPTY_USAGE, firestoreGenerationRepo, type FinishResult, type GenerationRepo } from "./repo.js";

const NOW = Date.UTC(2026, 11, 7, 12, 0, 0);
const LIMITS: BudgetSnapshot["limits"] = { maxLlmCalls: 3, costCeilingUsd: 0.75, maxInputTokens: 50_000 };
const BUDGET: BudgetSnapshot = { llmCalls: 1, costUsd: 0.12, limits: LIMITS };

let app: App;
let db: Firestore;
let nowMs: number;
let repo: GenerationRepo;

beforeAll(() => {
  if (!process.env.FIRESTORE_EMULATOR_HOST) throw new Error("Run with `npm run test:rules` (needs the emulator)");
  process.env.METADATA_SERVER_DETECTION ??= "none";
  app = initializeApp({ projectId: "demo-genesis" }, `generation-save-test-${randomUUID()}`);
  db = getFirestore(app);
  repo = firestoreGenerationRepo(() => db, () => new Date(nowMs));
});

afterAll(async () => {
  await deleteApp(app);
});

// Each test uses its own uid and project, so no clearing is needed.
let uid: string;
let projectId: string;
beforeEach(async () => {
  uid = `u-${randomUUID()}`;
  nowMs = NOW;
  const ref = db.collection("projects").doc();
  projectId = ref.id;
  await ref.set({
    ownerId: uid,
    name: "P",
    description: "",
    locationId: "loc1",
    deletedAt: null,
    passVersion: 1,
    latestSnapshotId: null,
    manifestFunctions: null,
    hasUnsnapshottedEdits: false,
    schemaVersion: 1,
    createdAt: Timestamp.fromMillis(NOW),
    updatedAt: Timestamp.fromMillis(NOW),
  });
});

const projectRef = () => db.doc(`projects/${projectId}`);
const child = (collection: string) => projectRef().collection(collection);

async function putFile(path: string, content: string, updatedBy: "generation" | "user" = "generation") {
  await child("files")
    .doc(encodePath(path))
    .set({ ownerId: uid, path, content, size: content.length, updatedAt: Timestamp.fromMillis(NOW), updatedBy, schemaVersion: 1 });
}

async function putMessage(text: string, atMs: number, owner = uid) {
  await child("messages").add({
    ownerId: owner,
    role: "user",
    kind: "prompt",
    text,
    generationId: "g0",
    createdAt: Timestamp.fromMillis(atMs),
    schemaVersion: 1,
  });
}

async function startRun(): Promise<string> {
  const generationId = repo.newGenerationId(projectId);
  await repo.createRun({
    uid,
    projectId,
    generationId,
    prompt: "Build a contact dashboard",
    promptVersion: "abcd1234",
    models: { generate: "m-gen", repair: "m-rep" },
    limits: LIMITS,
  });
  return generationId;
}

function finish(overrides: Partial<FinishResult> & Pick<FinishResult, "status">): FinishResult {
  return {
    changedFiles: [],
    scopes: [],
    failures: [],
    flags: [],
    snapshotId: null,
    error: null,
    summary: null,
    usage: EMPTY_USAGE,
    budget: BUDGET,
    durationMs: 4200,
    ...overrides,
  } as FinishResult;
}

describe("loadContext", () => {
  it("returns the project, its files by path and the latest messages oldest first", async () => {
    await putFile("src/main.ts", "main");
    await putFile("src/App.vue", "app", "user");
    for (let i = 1; i <= 4; i++) await putMessage(`m${i}`, NOW + i * 1000);

    const context = await repo.loadContext(uid, projectId, 3);
    expect(context?.project).toMatchObject({ id: projectId, passVersion: 1, hasUnsnapshottedEdits: false });
    expect(context?.files).toEqual([
      { path: "src/App.vue", content: "app", updatedBy: "user" },
      { path: "src/main.ts", content: "main", updatedBy: "generation" },
    ]);
    expect(context?.history.map((m) => m.text)).toEqual(["m2", "m3", "m4"]);
    expect(context?.history[0]).toEqual({ role: "user", kind: "prompt", text: "m2" });
  });

  it("another user's or a deleted project → null", async () => {
    expect(await repo.loadContext(`other-${uid}`, projectId, 6)).toBeNull();
    await projectRef().update({ deletedAt: Timestamp.fromMillis(NOW) });
    expect(await repo.loadContext(uid, projectId, 6)).toBeNull();
    expect(await repo.loadContext(uid, "doesNotExist", 6)).toBeNull();
  });
});

describe("run record", () => {
  it("createRun writes the record and the user's message", async () => {
    const generationId = await startRun();
    const t = Timestamp.fromMillis(NOW);
    expect((await child("generations").doc(generationId).get()).data()).toEqual({
      ownerId: uid,
      status: "generating",
      stage: "checking",
      plan: null,
      filesDone: [],
      currentFile: null,
      changedFiles: [],
      scopes: [],
      failures: [],
      flags: [],
      snapshotId: null,
      error: null,
      summary: null,
      usage: { calls: [], inputTokens: 0, outputTokens: 0, costUsd: 0 },
      budget: { llmCalls: 0, costUsd: 0, limits: LIMITS },
      promptVersion: "abcd1234",
      models: { generate: "m-gen", repair: "m-rep" },
      startedAt: t,
      firstTokenAt: null,
      endedAt: null,
      durationMs: null,
      cancelRequested: false,
      createdAt: t,
      updatedAt: t,
      schemaVersion: 1,
    });
    const messages = (await child("messages").get()).docs.map((d) => d.data());
    expect(messages).toEqual([
      { ownerId: uid, role: "user", kind: "prompt", text: "Build a contact dashboard", generationId, createdAt: t, schemaVersion: 1 },
    ]);
  });

  it("saveProgress writes only the given fields", async () => {
    const generationId = await startRun();
    nowMs = NOW + 2000;
    const plan = { steps: ["a"], files: ["src/App.vue"], apis: [], assumptions: [], provided: true };
    await repo.saveProgress(projectId, generationId, {
      stage: "generating",
      plan,
      filesDone: ["src/App.vue"],
      currentFile: "src/main.ts",
      firstTokenAtMs: NOW + 1500,
    });
    const doc = (await child("generations").doc(generationId).get()).data();
    expect(doc).toMatchObject({
      status: "generating",
      stage: "generating",
      plan,
      filesDone: ["src/App.vue"],
      currentFile: "src/main.ts",
      firstTokenAt: Timestamp.fromMillis(NOW + 1500),
      updatedAt: Timestamp.fromMillis(NOW + 2000),
      flags: [],
    });
    expect(Object.keys(doc ?? {})).not.toContain("partialText");
  });

  it("refused run writes nothing", async () => {
    await putFile("src/App.vue", "app");
    const before = (await projectRef().get()).data();
    const generationId = await startRun();
    nowMs = NOW + 4200;
    await repo.finishRun(uid, projectId, generationId, finish({ status: "refused", message: "I only build apps. Try: …" }));

    expect((await child("generations").doc(generationId).get()).data()).toMatchObject({
      status: "refused",
      snapshotId: null,
      changedFiles: [],
      endedAt: Timestamp.fromMillis(NOW + 4200),
      durationMs: 4200,
    });
    // No file changed, no snapshot, the project untouched; the chat has the refusal.
    expect((await child("files").get()).docs.map((d) => d.data().content)).toEqual(["app"]);
    expect((await child("snapshots").get()).size).toBe(0);
    expect((await projectRef().get()).data()).toEqual(before);
    const answers = (await child("messages").where("role", "==", "assistant").get()).docs.map((d) => d.data());
    expect(answers).toMatchObject([{ kind: "refusal", text: "I only build apps. Try: …", generationId }]);
  });

  it("a failed run gets an error message; a completed one none from finishRun", async () => {
    const failed = await startRun();
    await repo.finishRun(
      uid,
      projectId,
      failed,
      finish({
        status: "failed",
        message: "The model is unavailable.",
        error: { type: "llm-unavailable", title: "LLM unavailable", detail: "The model is unavailable." },
      }),
    );
    const completed = await startRun();
    await repo.finishRun(uid, projectId, completed, finish({ status: "completed", summary: "Done." }));

    expect((await child("generations").doc(failed).get()).get("error")).toMatchObject({ type: "llm-unavailable" });
    const answers = (await child("messages").where("role", "==", "assistant").get()).docs.map((d) => d.data());
    expect(answers).toMatchObject([{ kind: "error", generationId: failed }]);
  });
});
