// The hand-save transaction against the Firestore emulator (S7 AC2).
// Run: `npm run test:rules`.
import { randomUUID } from "node:crypto";

import { deleteApp, initializeApp, type App } from "firebase-admin/app";
import { getFirestore, Timestamp, type Firestore } from "firebase-admin/firestore";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { encodePath } from "../lib/paths.js";
import { firestoreFilesRepo, type FilesRepo } from "./repo.js";

const NOW = Date.UTC(2026, 11, 8, 12, 0, 0);
const CAP = 200;

let app: App;
let db: Firestore;
let repo: FilesRepo;

beforeAll(() => {
  if (!process.env.FIRESTORE_EMULATOR_HOST) throw new Error("Run with `npm run test:rules` (needs the emulator)");
  process.env.METADATA_SERVER_DETECTION ??= "none";
  app = initializeApp({ projectId: "demo-genesis" }, `files-save-test-${randomUUID()}`);
  db = getFirestore(app);
  repo = firestoreFilesRepo(() => db, () => NOW);
});

afterAll(async () => {
  await deleteApp(app);
});

// Each test uses its own uid and project, so no clearing is needed.
let uid: string;
let projectId: string;
beforeEach(async () => {
  uid = `u-${randomUUID()}`;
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
    createdAt: Timestamp.fromMillis(NOW - 60_000),
    updatedAt: Timestamp.fromMillis(NOW - 60_000),
  });
  await putFile("src/App.vue", "<template>old</template>");
  // Server-owned and over the cap on its own: must not count.
  await putFile("src/lib/highlevel.ts", "y".repeat(CAP + 1));
});

const projectRef = () => db.doc(`projects/${projectId}`);
const fileRef = (path: string) => projectRef().collection("files").doc(encodePath(path));

async function putFile(path: string, content: string) {
  await fileRef(path).set({
    ownerId: uid,
    path,
    content,
    size: Buffer.byteLength(content, "utf8"),
    updatedAt: Timestamp.fromMillis(NOW - 60_000),
    updatedBy: "generation",
    schemaVersion: 1,
  });
}

async function putLock(forProject: string, expiresAtMs: number) {
  await db.doc(`locks/${uid}`).set({
    generationId: "g1",
    projectId: forProject,
    expiresAt: Timestamp.fromMillis(expiresAtMs),
    createdAt: Timestamp.fromMillis(NOW - 1000),
  });
}

const save = (path: string, content: string) => repo.saveFile({ uid, projectId, path, content, maxProjectBytes: CAP });

describe("firestoreFilesRepo.saveFile", () => {
  it("file and project flag in one transaction", async () => {
    const result = await save("src/App.vue", "<template>new</template>");

    expect(result).toEqual({ ok: true, file: { path: "src/App.vue", size: 24, updatedAtMs: NOW } });
    const file = (await fileRef("src/App.vue").get()).data();
    expect(file).toEqual({
      ownerId: uid,
      path: "src/App.vue",
      content: "<template>new</template>",
      size: 24,
      updatedAt: Timestamp.fromMillis(NOW),
      updatedBy: "user",
      schemaVersion: 1,
    });
    const project = (await projectRef().get()).data();
    expect(project?.hasUnsnapshottedEdits).toBe(true);
    expect(project?.updatedAt).toEqual(Timestamp.fromMillis(NOW));
  });

  it("missing file or foreign project writes nothing", async () => {
    expect(await save("src/Nope.vue", "x")).toEqual({ ok: false, kind: "file-not-found" });
    expect((await fileRef("src/Nope.vue").get()).exists).toBe(false);
    expect(await repo.saveFile({ uid: "someone-else", projectId, path: "src/App.vue", content: "x", maxProjectBytes: CAP }))
      .toEqual({ ok: false, kind: "project-not-found" });
    expect((await projectRef().get()).get("hasUnsnapshottedEdits")).toBe(false);
  });

  it("a deleted project writes nothing", async () => {
    await projectRef().update({ deletedAt: Timestamp.fromMillis(NOW) });
    expect(await save("src/App.vue", "x")).toEqual({ ok: false, kind: "project-not-found" });
    expect((await fileRef("src/App.vue").get()).get("content")).toBe("<template>old</template>");
  });

  it("a lock for this project blocks; another project's or an expired one does not", async () => {
    await putLock(projectId, NOW + 60_000);
    expect(await save("src/App.vue", "x")).toEqual({ ok: false, kind: "generation-in-progress" });
    expect((await fileRef("src/App.vue").get()).get("content")).toBe("<template>old</template>");

    await putLock("other-project", NOW + 60_000);
    expect((await save("src/App.vue", "a")).ok).toBe(true);

    await putLock(projectId, NOW - 1);
    expect((await save("src/App.vue", "b")).ok).toBe(true);
  });

  it("over the project cap writes nothing", async () => {
    await putFile("src/Other.vue", "o".repeat(100));
    // 101 + 100 = 201 > 200; the server-owned file is not counted.
    expect(await save("src/App.vue", "a".repeat(101))).toEqual({ ok: false, kind: "project-too-large", totalBytes: 201 });
    expect((await fileRef("src/App.vue").get()).get("updatedBy")).toBe("generation");
    // Exactly at the cap, with the old content replaced (not added).
    expect((await save("src/App.vue", "a".repeat(100))).ok).toBe(true);
  });
});
