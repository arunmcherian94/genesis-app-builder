// The restore transaction against the Firestore emulator (S8 AC2).
// Run: `npm run test:rules`.
import { randomUUID } from "node:crypto";

import { deleteApp, initializeApp, type App } from "firebase-admin/app";
import { getFirestore, Timestamp, type Firestore } from "firebase-admin/firestore";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { highlevelModuleSource } from "../generation/highlevelModule.js";
import { encodePath } from "../lib/paths.js";
import { firestoreSnapshotsRepo, type Restored, type SnapshotsRepo } from "./repo.js";

const NOW = Date.UTC(2026, 11, 8, 12, 0, 0);
const EARLIER = Timestamp.fromMillis(NOW - 60_000);
const TIMEOUT_MS = 20_000;

const APP = `<template><p>{{ n }}</p></template>
<script setup lang="ts">
import { ref } from "vue";
import { contacts } from "./lib/highlevel";
const n = ref(0);
contacts.search({ query: "" }).then((page) => (n.value = page.items.length));
</script>
`;
const MAIN = `import { createApp } from "vue";\nimport App from "./App.vue";\ncreateApp(App).mount("#app");\n`;

let app: App;
let db: Firestore;
let repo: SnapshotsRepo;

beforeAll(() => {
  if (!process.env.FIRESTORE_EMULATOR_HOST) throw new Error("Run with `npm run test:rules` (needs the emulator)");
  process.env.METADATA_SERVER_DETECTION ??= "none";
  app = initializeApp({ projectId: "demo-genesis" }, `snapshots-restore-test-${randomUUID()}`);
  db = getFirestore(app);
  repo = firestoreSnapshotsRepo(() => db, () => NOW);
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
    latestSnapshotId: "s-latest",
    manifestFunctions: [],
    hasUnsnapshottedEdits: false,
    schemaVersion: 1,
    createdAt: EARLIER,
    updatedAt: EARLIER,
  });
});

const projectRef = () => db.doc(`projects/${projectId}`);
const child = (collection: string) => projectRef().collection(collection);

async function putFile(path: string, content: string, updatedBy = "generation") {
  await child("files")
    .doc(encodePath(path))
    .set({ ownerId: uid, path, content, size: Buffer.byteLength(content), updatedAt: EARLIER, updatedBy, schemaVersion: 1 });
}

/** A snapshot to restore from, in the shape the S6 save writes. */
async function putSnapshot(files: Record<string, string>, format = "inline-v1"): Promise<string> {
  const list = Object.entries(files).map(([path, content]) => ({ path, content }));
  const ref = await child("snapshots").add({
    ownerId: uid,
    format,
    source: "generation",
    generationId: "g1",
    restoredFrom: null,
    files: list,
    fileCount: list.length,
    totalBytes: list.reduce((n, f) => n + Buffer.byteLength(f.content), 0),
    createdAt: EARLIER,
    schemaVersion: 1,
  });
  return ref.id;
}

async function filesByPath(): Promise<Record<string, Record<string, unknown>>> {
  const snap = await child("files").get();
  return Object.fromEntries(snap.docs.map((d) => [String(d.get("path")), { id: d.id, ...d.data() }]));
}

async function restore(snapshotId: string, asUid = uid): Promise<Restored> {
  const result = await repo.restore({ uid: asUid, projectId, snapshotId, requestTimeoutMs: TIMEOUT_MS });
  if (!result.ok) throw new Error(`restore refused: ${result.kind}`);
  return result.restored;
}

describe("firestoreSnapshotsRepo.restore", () => {
  it("hand edits get a manual snapshot first", async () => {
    const source = await putSnapshot({ "src/App.vue": APP, "src/main.ts": MAIN });
    await putFile("src/App.vue", "<template>hand edit</template>\n", "user");
    await putFile("src/main.ts", MAIN);
    await projectRef().update({ hasUnsnapshottedEdits: true });

    const restored = await restore(source);

    expect(restored.manualSnapshotId).toEqual(expect.any(String));
    const manual = (await child("snapshots").doc(String(restored.manualSnapshotId)).get()).data();
    expect(manual).toEqual({
      ownerId: uid,
      format: "inline-v1",
      source: "manual",
      generationId: null,
      restoredFrom: null,
      files: [
        { path: "src/App.vue", content: "<template>hand edit</template>\n" },
        { path: "src/main.ts", content: MAIN },
      ],
      fileCount: 2,
      totalBytes: Buffer.byteLength("<template>hand edit</template>\n") + Buffer.byteLength(MAIN),
      // Just before the restore snapshot, so the list shows it first.
      createdAt: Timestamp.fromMillis(NOW - 1),
      schemaVersion: 1,
    });
    expect((await filesByPath())["src/App.vue"]?.content).toBe(APP);

    // Without hand edits there is no manual snapshot.
    const again = await restore(source);
    expect(again.manualSnapshotId).toBeNull();
    expect((await child("snapshots").get()).size).toBe(4); // source, manual, two restores
  });

  it("files not in the snapshot are deleted", async () => {
    const source = await putSnapshot({ "src/App.vue": APP, "src/main.ts": MAIN, "src/Added.vue": "<template>a</template>\n" });
    await putFile("src/App.vue", "<template>newer</template>\n");
    await putFile("src/main.ts", MAIN);
    await putFile("src/Extra.vue", "<template>extra</template>\n");

    const restored = await restore(source);

    const files = await filesByPath();
    expect(Object.keys(files).sort()).toEqual([
      "app.manifest.json",
      "src/Added.vue",
      "src/App.vue",
      "src/lib/highlevel.ts",
      "src/main.ts",
    ]);
    // Written with the full document shape, under the path function's ID.
    expect(files["src/App.vue"]).toEqual({
      id: encodePath("src/App.vue"),
      ownerId: uid,
      path: "src/App.vue",
      content: APP,
      size: Buffer.byteLength(APP),
      updatedAt: Timestamp.fromMillis(NOW),
      updatedBy: "restore",
      schemaVersion: 1,
    });
    expect(files["src/Added.vue"]?.updatedBy).toBe("restore");
    // Unchanged files are not rewritten.
    expect(files["src/main.ts"]).toMatchObject({ updatedBy: "generation", updatedAt: EARLIER });
    // App, Added, highlevel.ts and the manifest written; Extra deleted.
    expect(restored).toMatchObject({ fileCount: 5, written: 4, deleted: 1 });
  });

  it("server-owned files and manifest rebuilt", async () => {
    const source = await putSnapshot({
      "src/App.vue": APP,
      "src/main.ts": MAIN,
      // Stale copies in the snapshot never come back.
      "src/lib/highlevel.ts": "export const stale = true;\n",
      "app.manifest.json": "{}\n",
      "src/lib/genesisRuntime.ts": "export const runtime = {};\n",
    });
    await putFile("src/main.ts", MAIN);

    await restore(source);

    const files = await filesByPath();
    expect(files["src/lib/highlevel.ts"]?.content).toBe(highlevelModuleSource({ requestTimeoutMs: TIMEOUT_MS }));
    expect(JSON.parse(String(files["app.manifest.json"]?.content))).toEqual({
      version: 1,
      functions: ["contacts.search"],
      scopes: ["contacts.readonly"],
    });
    expect(files["src/lib/genesisRuntime.ts"]).toBeUndefined();
    expect((await projectRef().get()).get("manifestFunctions")).toEqual(["contacts.search"]);
  });

  it("passVersion bumps and the edit flag clears", async () => {
    const source = await putSnapshot({ "src/App.vue": APP, "src/main.ts": MAIN });
    await putFile("src/App.vue", "<template>x</template>\n", "user");
    await projectRef().update({ hasUnsnapshottedEdits: true });

    const restored = await restore(source);

    expect(restored).toMatchObject({ restoredFrom: source, passVersion: 2 });
    const project = (await projectRef().get()).data();
    expect(project).toMatchObject({
      latestSnapshotId: restored.snapshotId,
      passVersion: 2,
      hasUnsnapshottedEdits: false,
      updatedAt: Timestamp.fromMillis(NOW),
    });
    const snapshot = (await child("snapshots").doc(restored.snapshotId).get()).data();
    const paths = ["app.manifest.json", "src/App.vue", "src/lib/highlevel.ts", "src/main.ts"];
    expect(snapshot).toMatchObject({
      ownerId: uid,
      format: "inline-v1",
      source: "restore",
      generationId: null,
      restoredFrom: source,
      fileCount: 4,
      createdAt: Timestamp.fromMillis(NOW),
      schemaVersion: 1,
    });
    // The whole resulting project, sorted by path, its bytes summed.
    const snapFiles = snapshot?.files as { path: string; content: string }[];
    expect(snapFiles.map((f) => f.path)).toEqual(paths);
    const files = await filesByPath();
    expect(snapFiles.map((f) => f.content)).toEqual(paths.map((p) => files[p]?.content));
    expect(snapshot?.totalBytes).toBe(snapFiles.reduce((n, f) => n + Buffer.byteLength(f.content), 0));
  });

  it("a snapshot with a file that doesn't parse still restores", async () => {
    const broken = `<template><p>{{ n }}</p></template>\n<script setup lang="ts">\nconst = ;\n</script>\n`;
    const source = await putSnapshot({ "src/App.vue": broken, "src/main.ts": MAIN });

    const restored = await restore(source);

    const files = await filesByPath();
    expect(files["src/App.vue"]?.content).toBe(broken);
    expect(JSON.parse(String(files["app.manifest.json"]?.content)).functions).toEqual([]);
    expect(restored.passVersion).toBe(2);
  });

  it("a snapshot from another project is 404", async () => {
    // A second project of the same user, with a snapshot of its own.
    const otherRef = db.collection("projects").doc();
    await otherRef.set({
      ownerId: uid, name: "Other", description: "", locationId: "loc1", deletedAt: null, passVersion: 1,
      latestSnapshotId: "x", manifestFunctions: [], hasUnsnapshottedEdits: false, schemaVersion: 1,
      createdAt: EARLIER, updatedAt: EARLIER,
    });
    const foreignRef = await otherRef.collection("snapshots").add({
      ownerId: uid, format: "inline-v1", source: "generation", generationId: "g1", restoredFrom: null,
      files: [{ path: "src/App.vue", content: APP }], fileCount: 1, totalBytes: Buffer.byteLength(APP),
      createdAt: EARLIER, schemaVersion: 1,
    });
    await putFile("src/App.vue", "<template>keep</template>\n");

    const result = await repo.restore({ uid, projectId, snapshotId: foreignRef.id, requestTimeoutMs: TIMEOUT_MS });

    expect(result).toEqual({ ok: false, kind: "snapshot-not-found" });
    expect((await projectRef().get()).get("passVersion")).toBe(1);
    const files = await filesByPath();
    expect(Object.keys(files)).toEqual(["src/App.vue"]);
    expect(files["src/App.vue"]?.content).toBe("<template>keep</template>\n");
  });

  it("a snapshot with an invalid path is 422 and writes nothing", async () => {
    const bad = await putSnapshot({ "src/App.vue": APP, "../evil.ts": "x" });
    await putFile("src/App.vue", "<template>keep</template>\n");

    const result = await repo.restore({ uid, projectId, snapshotId: bad, requestTimeoutMs: TIMEOUT_MS });

    expect(result).toEqual({ ok: false, kind: "unknown-format" });
    expect((await projectRef().get()).get("passVersion")).toBe(1);
    expect(Object.keys(await filesByPath())).toEqual(["src/App.vue"]);
    expect((await filesByPath())["src/App.vue"]?.content).toBe("<template>keep</template>\n");
    expect((await child("snapshots").get()).size).toBe(1);
  });

  it("a refused restore writes nothing", async () => {
    const source = await putSnapshot({ "src/App.vue": APP });
    const unknown = await putSnapshot({ "src/App.vue": APP }, "gzip-v9");
    await putFile("src/App.vue", "<template>keep</template>\n");
    const attempt = (snapshotId: string, asUid = uid) =>
      repo.restore({ uid: asUid, projectId, snapshotId, requestTimeoutMs: TIMEOUT_MS });

    expect(await attempt(source, "someone-else")).toEqual({ ok: false, kind: "project-not-found" });
    expect(await attempt("nope")).toEqual({ ok: false, kind: "snapshot-not-found" });
    expect(await attempt(unknown)).toEqual({ ok: false, kind: "unknown-format" });
    await db.doc(`locks/${uid}`).set({
      generationId: "g2",
      projectId,
      expiresAt: Timestamp.fromMillis(NOW + 60_000),
      createdAt: Timestamp.fromMillis(NOW - 1000),
    });
    expect(await attempt(source)).toEqual({ ok: false, kind: "generation-in-progress" });

    expect((await filesByPath())["src/App.vue"]?.content).toBe("<template>keep</template>\n");
    expect((await projectRef().get()).get("passVersion")).toBe(1);
    expect((await child("snapshots").get()).size).toBe(2);

    // A lock held for another project, or an expired one, does not block.
    await db.doc(`locks/${uid}`).update({ projectId: "other" });
    expect((await attempt(source)).ok).toBe(true);
    await db.doc(`locks/${uid}`).update({ projectId, expiresAt: Timestamp.fromMillis(NOW - 1) });
    expect((await attempt(source)).ok).toBe(true);
  });
});
