// The projects repo's Firestore transactions and list query against the
// Firestore emulator. Run: `npm run test:rules`.
import { randomUUID } from "node:crypto";

import { deleteApp, initializeApp, type App } from "firebase-admin/app";
import { getFirestore, Timestamp, type Firestore } from "firebase-admin/firestore";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { firestoreProjectsRepo, LOCATION_NOT_CONNECTED, type ProjectRecord, type ProjectsRepo } from "./repo.js";

const NOW = 1_800_000_000_000;

let app: App;
let db: Firestore;
let repo: ProjectsRepo;

beforeAll(() => {
  if (!process.env.FIRESTORE_EMULATOR_HOST) throw new Error("Run with `npm run test:rules` (needs the emulator)");
  process.env.METADATA_SERVER_DETECTION ??= "none";
  app = initializeApp({ projectId: "demo-genesis" }, `projects-repo-test-${randomUUID()}`);
  db = getFirestore(app);
  repo = firestoreProjectsRepo(() => db);
});

afterAll(async () => {
  await deleteApp(app);
});

// Each test uses its own uid, so no clearing is needed.
let uid: string;
beforeEach(() => {
  uid = `u-${randomUUID()}`;
});

async function addLocation(owner: string, locationId: string, status: string) {
  await db.doc(`users/${owner}/locations/${locationId}`).set({ status, schemaVersion: 1 });
}

async function ownProjectCount(owner: string): Promise<number> {
  return (await db.collection("projects").where("ownerId", "==", owner).get()).size;
}

async function createOk(owner: string, nowMs: number, name = "P"): Promise<ProjectRecord> {
  const created = await repo.create({ uid: owner, name, description: "", locationId: "loc1" }, nowMs);
  if (created === LOCATION_NOT_CONNECTED) throw new Error("expected a project");
  return created;
}

describe("create", () => {
  it("creates the project for a connected location", async () => {
    await addLocation(uid, "loc1", "connected");
    const created = await createOk(uid, NOW, "Contact dashboard");

    const doc = (await db.doc(`projects/${created.id}`).get()).data();
    expect(doc).toEqual({
      ownerId: uid,
      name: "Contact dashboard",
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
    expect(created).toMatchObject({ name: "Contact dashboard", createdAtMs: NOW, updatedAtMs: NOW });
  });

  it("refuses a missing or needs-reconnect location, writing nothing", async () => {
    await addLocation(uid, "locStale", "needs_reconnect");
    // Another user's connected location with the same ID does not count.
    await addLocation(`other-${uid}`, "loc1", "connected");
    for (const locationId of ["loc1", "locStale"]) {
      const result = await repo.create({ uid, name: "P", description: "", locationId }, NOW);
      expect(result).toBe(LOCATION_NOT_CONNECTED);
    }
    expect(await ownProjectCount(uid)).toBe(0);
  });
});

describe("list", () => {
  it("returns only the caller's non-deleted projects, newest first, up to the limit", async () => {
    await addLocation(uid, "loc1", "connected");
    const oldest = await createOk(uid, NOW);
    const middle = await createOk(uid, NOW + 1000);
    const deleted = await createOk(uid, NOW + 2000);
    const newest = await createOk(uid, NOW + 3000);
    expect(await repo.softDelete(uid, deleted.id, NOW + 4000)).toBe(true);

    const other = `other-${uid}`;
    await addLocation(other, "loc1", "connected");
    await createOk(other, NOW + 5000);

    expect((await repo.list(uid, 10)).map((p) => p.id)).toEqual([newest.id, middle.id, oldest.id]);
    expect((await repo.list(uid, 2)).map((p) => p.id)).toEqual([newest.id, middle.id]);
  });
});

describe("S6 fields", () => {
  it("a document without them reads as null / false; set values read back", async () => {
    const legacy = db.collection("projects").doc();
    const base = {
      ownerId: uid,
      name: "Old",
      description: "",
      locationId: "loc1",
      deletedAt: null,
      passVersion: 1,
      latestSnapshotId: null,
      schemaVersion: 1,
      createdAt: Timestamp.fromMillis(NOW),
      updatedAt: Timestamp.fromMillis(NOW),
    };
    await legacy.set(base);
    expect(await repo.get(uid, legacy.id)).toMatchObject({ manifestFunctions: null, hasUnsnapshottedEdits: false });

    await legacy.update({ manifestFunctions: ["contacts.search"], hasUnsnapshottedEdits: true });
    expect(await repo.get(uid, legacy.id)).toMatchObject({
      manifestFunctions: ["contacts.search"],
      hasUnsnapshottedEdits: true,
    });
  });
});

describe("get / update / softDelete", () => {
  it("updates only the given fields and bumps updatedAt", async () => {
    await addLocation(uid, "loc1", "connected");
    const created = await createOk(uid, NOW, "Old");
    const updated = await repo.update(uid, created.id, { name: "New" }, NOW + 1000);
    expect(updated).toMatchObject({ name: "New", description: "", createdAtMs: NOW, updatedAtMs: NOW + 1000 });
    expect(await repo.get(uid, created.id)).toEqual(updated);
  });

  it("soft delete keeps the document; a deleted project is refused by get, update and delete", async () => {
    await addLocation(uid, "loc1", "connected");
    const created = await createOk(uid, NOW, "Keep");
    expect(await repo.softDelete(uid, created.id, NOW + 1000)).toBe(true);

    const doc = (await db.doc(`projects/${created.id}`).get()).data();
    expect(doc).toMatchObject({ deletedAt: Timestamp.fromMillis(NOW + 1000), updatedAt: Timestamp.fromMillis(NOW + 1000) });

    expect(await repo.get(uid, created.id)).toBeNull();
    expect(await repo.update(uid, created.id, { name: "Back" }, NOW + 2000)).toBeNull();
    expect(await repo.softDelete(uid, created.id, NOW + 2000)).toBe(false);
    const after = (await db.doc(`projects/${created.id}`).get()).data();
    expect(after).toMatchObject({ name: "Keep", deletedAt: Timestamp.fromMillis(NOW + 1000) });
  });

  it("another user's project is refused by get, update and delete", async () => {
    await addLocation(uid, "loc1", "connected");
    const created = await createOk(uid, NOW, "Mine");
    const other = `other-${uid}`;
    expect(await repo.get(other, created.id)).toBeNull();
    expect(await repo.update(other, created.id, { name: "Theirs" }, NOW + 1000)).toBeNull();
    expect(await repo.softDelete(other, created.id, NOW + 1000)).toBe(false);
    expect(await repo.get(uid, created.id)).toMatchObject({ name: "Mine", updatedAtMs: NOW });
    expect(await repo.get(uid, "doesNotExist")).toBeNull();
  });
});
