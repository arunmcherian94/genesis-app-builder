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
    for (let i = 1; i <= 7; i++) await putMessage(`m${i}`, NOW + i * 1000);

    // Reads twice the limit (6 of 7), so the prompt can drop errors and still fill its limit.
    const context = await repo.loadContext(uid, projectId, 3);
    expect(context?.project).toMatchObject({ id: projectId, passVersion: 1, hasUnsnapshottedEdits: false });
    expect(context?.files).toEqual([
      { path: "src/App.vue", content: "app", updatedBy: "user" },
      { path: "src/main.ts", content: "main", updatedBy: "generation" },
    ]);
    expect(context?.history.map((m) => m.text)).toEqual(["m2", "m3", "m4", "m5", "m6", "m7"]);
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

describe("saveResult", () => {
  const APP = `<template><p>{{ n }}</p></template>
<script setup lang="ts">
import { ref } from "vue";
import { contacts } from "./lib/highlevel";
const n = ref(0);
contacts.search({ query: "" }).then((page) => (n.value = page.items.length));
</script>
`;
  const MAIN = `import { createApp } from "vue";\nimport App from "./App.vue";\ncreateApp(App).mount("#app");\n`;

  const save = (overrides: Partial<Parameters<GenerationRepo["saveResult"]>[0]> = {}) =>
    repo.saveResult({
      uid,
      projectId,
      generationId: "g1",
      files: [
        { path: "src/App.vue", content: APP },
        { path: "src/main.ts", content: MAIN },
      ],
      deletes: [],
      summary: "Built a contact counter.",
      requestTimeoutMs: 20_000,
      ...overrides,
    });

  async function filesByPath(): Promise<Record<string, Record<string, unknown>>> {
    const snap = await child("files").get();
    return Object.fromEntries(snap.docs.map((d) => [d.data().path as string, { id: d.id, ...d.data() }]));
  }

  it("files, snapshot, passVersion and message in one batch", async () => {
    const result = await save();

    const files = await filesByPath();
    expect(Object.keys(files).sort()).toEqual(["app.manifest.json", "src/App.vue", "src/lib/highlevel.ts", "src/main.ts"]);
    expect(files["src/App.vue"]).toMatchObject({
      id: "src%2FApp.vue",
      ownerId: uid,
      path: "src/App.vue",
      content: APP,
      size: Buffer.byteLength(APP),
      updatedBy: "generation",
      updatedAt: Timestamp.fromMillis(NOW),
      schemaVersion: 1,
    });
    // Doc IDs come from the path function; the UI reads the path field.
    for (const [path, doc] of Object.entries(files)) expect(doc.id).toBe(encodePath(path));
    expect(JSON.parse(String(files["app.manifest.json"]?.content))).toEqual({
      version: 1,
      functions: ["contacts.search"],
      scopes: ["contacts.readonly"],
    });
    expect(String(files["src/lib/highlevel.ts"]?.content)).toContain("20000");

    expect(result).toEqual({
      snapshotId: expect.any(String),
      manualSnapshotId: null,
      changedFiles: [
        { path: "app.manifest.json", change: "added" },
        { path: "src/App.vue", change: "added" },
        { path: "src/lib/highlevel.ts", change: "added" },
        { path: "src/main.ts", change: "added" },
      ],
      scopes: ["contacts.readonly"],
      manifestFunctions: ["contacts.search"],
      passVersion: 2,
    });

    const snapshots = (await child("snapshots").get()).docs;
    expect(snapshots).toHaveLength(1);
    const snapshot = snapshots[0]!;
    expect(snapshot.id).toBe(result.snapshotId);
    expect(snapshot.data()).toMatchObject({
      ownerId: uid,
      format: "inline-v1",
      source: "generation",
      generationId: "g1",
      restoredFrom: null,
      fileCount: 4,
      createdAt: Timestamp.fromMillis(NOW),
      schemaVersion: 1,
    });
    const snapFiles = snapshot.get("files") as { path: string; content: string }[];
    expect(snapFiles.map((f) => f.path)).toEqual(["app.manifest.json", "src/App.vue", "src/lib/highlevel.ts", "src/main.ts"]);
    expect(snapshot.get("totalBytes")).toBe(snapFiles.reduce((n, f) => n + Buffer.byteLength(f.content), 0));

    expect((await projectRef().get()).data()).toMatchObject({
      latestSnapshotId: result.snapshotId,
      passVersion: 2,
      manifestFunctions: ["contacts.search"],
      hasUnsnapshottedEdits: false,
      updatedAt: Timestamp.fromMillis(NOW),
    });
    const answers = (await child("messages").get()).docs.map((d) => d.data());
    expect(answers).toEqual([
      {
        ownerId: uid,
        role: "assistant",
        kind: "summary",
        text: "Built a contact counter.",
        generationId: "g1",
        createdAt: Timestamp.fromMillis(NOW),
        schemaVersion: 1,
      },
    ]);
  });

  it("a second save reports only real changes", async () => {
    await save();
    nowMs = NOW + 1000;
    const result = await save({ generationId: "g2", files: [{ path: "src/main.ts", content: `${MAIN}// v2\n` }] });
    // highlevel.ts and the manifest are rewritten unchanged, so they aren't listed.
    expect(result.changedFiles).toEqual([{ path: "src/main.ts", change: "modified" }]);
    expect(result.passVersion).toBe(3);
  });

  it("hand edits get a manual snapshot first", async () => {
    await save();
    // S7's file save: a hand edit, flagged on the project.
    await putFile("src/main.ts", `${MAIN}// edited by hand\n`, "user");
    await projectRef().update({ hasUnsnapshottedEdits: true });

    nowMs = NOW + 60_000;
    const result = await save({ generationId: "g2", files: [{ path: "src/App.vue", content: `${APP}<!-- v2 -->\n` }] });
    expect(result.manualSnapshotId).toEqual(expect.any(String));

    const manual = (await child("snapshots").doc(result.manualSnapshotId!).get()).data();
    expect(manual).toMatchObject({
      source: "manual",
      generationId: null,
      fileCount: 4,
      createdAt: Timestamp.fromMillis(NOW + 60_000 - 1),
    });
    const manualMain = (manual?.files as { path: string; content: string }[]).find((f) => f.path === "src/main.ts");
    expect(manualMain?.content).toContain("edited by hand");

    // The hand edit is kept in the new project too (the model didn't touch main.ts).
    const generated = (await child("snapshots").doc(result.snapshotId).get()).data();
    const generatedMain = (generated?.files as { path: string; content: string }[]).find((f) => f.path === "src/main.ts");
    expect(generatedMain?.content).toContain("edited by hand");
    expect((await projectRef().get()).data()).toMatchObject({ hasUnsnapshottedEdits: false, latestSnapshotId: result.snapshotId });
    expect((await child("snapshots").get()).size).toBe(3);
  });

  it("no hand edits → no manual snapshot", async () => {
    await save();
    await save({ generationId: "g2", files: [{ path: "src/main.ts", content: `${MAIN}// v2\n` }] });
    const sources = (await child("snapshots").get()).docs.map((d) => d.get("source") as string);
    expect(sources).toEqual(["generation", "generation"]);
  });

  it("delete removes the file and the snapshot reflects it", async () => {
    await save({
      files: [
        { path: "src/App.vue", content: APP },
        { path: "src/main.ts", content: MAIN },
        { path: "src/components/Old.vue", content: "<template><p>old</p></template>\n" },
      ],
    });
    const result = await save({
      generationId: "g2",
      files: [{ path: "src/main.ts", content: `${MAIN}// v2\n` }],
      deletes: ["src/components/Old.vue", "src/components/NeverExisted.vue"],
    });

    expect(result.changedFiles).toEqual([
      { path: "src/components/Old.vue", change: "deleted" },
      { path: "src/main.ts", change: "modified" },
    ]);
    expect(Object.keys(await filesByPath())).not.toContain("src/components/Old.vue");
    const snapshot = (await child("snapshots").doc(result.snapshotId).get()).data();
    expect((snapshot?.files as { path: string }[]).map((f) => f.path)).toEqual([
      "app.manifest.json",
      "src/App.vue",
      "src/lib/highlevel.ts",
      "src/main.ts",
    ]);
  });

  it("model cannot overwrite highlevel.ts", async () => {
    await save();
    const before = await filesByPath();
    for (const bad of [
      { files: [{ path: "src/lib/highlevel.ts", content: "export const x = 1;\n" }] },
      { files: [{ path: "app.manifest.json", content: "{}" }] },
      { files: [], deletes: ["src/lib/highlevel.ts"] },
      { files: [{ path: "src/lib/genesisRuntime.ts", content: "export const runtime = {};\n" }] },
    ]) {
      await expect(save({ generationId: "g2", ...bad })).rejects.toMatchObject({ code: "server-owned-path" });
    }
    expect(await filesByPath()).toEqual(before);
    expect((await child("snapshots").get()).size).toBe(1);
    expect((await projectRef().get()).get("passVersion")).toBe(2);
  });

  it("refuses bad input, writing nothing", async () => {
    await expect(save({ files: [], deletes: [] })).rejects.toMatchObject({ code: "nothing-to-save" });
    await expect(save({ files: [{ path: "../x.ts", content: "" }] })).rejects.toMatchObject({ code: "invalid-path" });
    await expect(
      save({ files: [{ path: "src/a.ts", content: "" }], deletes: ["src/a.ts"] }),
    ).rejects.toMatchObject({ code: "duplicate-path" });
    const huge = "x".repeat(1_000_001);
    await expect(save({ files: [{ path: "src/huge.ts", content: huge }] })).rejects.toMatchObject({
      code: "snapshot-too-large",
    });
    await expect(save({ uid: `other-${uid}` })).rejects.toMatchObject({ code: "project-not-found" });
    await projectRef().update({ deletedAt: Timestamp.fromMillis(NOW) });
    await expect(save()).rejects.toMatchObject({ code: "project-not-found" });

    expect((await child("files").get()).size).toBe(0);
    expect((await child("snapshots").get()).size).toBe(0);
    expect((await child("messages").get()).size).toBe(0);
    expect((await projectRef().get()).get("passVersion")).toBe(1);
  });
});
