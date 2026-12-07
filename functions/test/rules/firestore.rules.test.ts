// Firestore rules tests (S3 AC5, S4 AC5). Run on the emulator: `npm run test:rules`.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
  type RulesTestEnvironment,
} from "@firebase/rules-unit-testing";
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  limit,
  orderBy,
  query,
  setDoc,
  Timestamp,
  updateDoc,
  where,
} from "firebase/firestore";
import { afterAll, beforeAll, beforeEach, describe, it } from "vitest";

const RULES_PATH = fileURLToPath(new URL("../../../firestore.rules", import.meta.url));

const OWNER = "owner-uid";
const OTHER = "other-uid";
const LOC = "loc-1";
const LIVE = "p-live";
const DELETED = "p-deleted";
const OTHERS = "p-others";

// A project doc as the API writes it (D20); deletedAt is null while live.
const project = (ownerId: string, deletedAt: Timestamp | null, createdMs: number) => ({
  ownerId,
  name: "Contact dashboard",
  description: "",
  locationId: LOC,
  deletedAt,
  passVersion: 1,
  latestSnapshotId: null,
  schemaVersion: 1,
  createdAt: Timestamp.fromMillis(createdMs),
  updatedAt: Timestamp.fromMillis(createdMs),
});

let env: RulesTestEnvironment;

beforeAll(async () => {
  // Host/port come from FIRESTORE_EMULATOR_HOST, set by `firebase emulators:exec`.
  env = await initializeTestEnvironment({
    projectId: "demo-genesis",
    firestore: { rules: readFileSync(RULES_PATH, "utf8") },
  });
});

afterAll(async () => {
  await env.cleanup();
});

beforeEach(async () => {
  await env.clearFirestore();
  await env.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    await setDoc(doc(db, `users/${OWNER}/locations/${LOC}`), {
      locationName: "Test",
      status: "connected",
      schemaVersion: 1,
    });
    await setDoc(doc(db, `hlConnections/${OWNER}_${LOC}`), {
      uid: OWNER,
      locationId: LOC,
      accessToken: "fake-access",
      refreshToken: "fake-refresh",
    });
    await setDoc(doc(db, "oauthStates/nonce-1"), { uid: OWNER, usedAt: null });
    await setDoc(doc(db, `projects/${LIVE}`), project(OWNER, null, 1));
    await setDoc(doc(db, `projects/${DELETED}`), project(OWNER, Timestamp.fromMillis(3), 2));
    await setDoc(doc(db, `projects/${OTHERS}`), project(OTHER, null, 3));
    await setDoc(doc(db, `projects/${LIVE}/files/f1`), { ownerId: OWNER, path: "src/App.vue" });
    await setDoc(doc(db, `projects/${OTHERS}/files/f1`), { ownerId: OTHER, path: "src/App.vue" });
    await setDoc(doc(db, `projects/${LIVE}/messages/m1`), { ownerId: OWNER, role: "user", createdAt: Timestamp.fromMillis(1) });
    await setDoc(doc(db, `projects/${LIVE}/snapshots/s1`), { ownerId: OWNER, source: "generation", createdAt: Timestamp.fromMillis(1) });
    await setDoc(doc(db, `locks/${OWNER}`), { generationId: "g1", projectId: LIVE });
    await setDoc(doc(db, `quotas/gen_${OWNER}_2026-12-07`), { count: 1 });
    await setDoc(doc(db, "spend/2026-12-07"), { usd: 0.5 });
  });
});

const ownerDb = () => env.authenticatedContext(OWNER).firestore();
const otherDb = () => env.authenticatedContext(OTHER).firestore();
const anonDb = () => env.unauthenticatedContext().firestore();

describe("users/{uid}/locations", () => {
  it("owner can get their own location doc", async () => {
    await assertSucceeds(getDoc(doc(ownerDb(), `users/${OWNER}/locations/${LOC}`)));
  });

  it("owner can list their own locations", async () => {
    await assertSucceeds(getDocs(collection(ownerDb(), `users/${OWNER}/locations`)));
  });

  it("another user can't get or list them", async () => {
    await assertFails(getDoc(doc(otherDb(), `users/${OWNER}/locations/${LOC}`)));
    await assertFails(getDocs(collection(otherDb(), `users/${OWNER}/locations`)));
  });

  it("unauthenticated clients can't get or list them", async () => {
    await assertFails(getDoc(doc(anonDb(), `users/${OWNER}/locations/${LOC}`)));
    await assertFails(getDocs(collection(anonDb(), `users/${OWNER}/locations`)));
  });

  it("owner can't create, update or delete them", async () => {
    const db = ownerDb();
    await assertFails(setDoc(doc(db, `users/${OWNER}/locations/new`), { status: "connected" }));
    await assertFails(updateDoc(doc(db, `users/${OWNER}/locations/${LOC}`), { status: "needs_reconnect" }));
    await assertFails(deleteDoc(doc(db, `users/${OWNER}/locations/${LOC}`)));
  });

  it("owner can't read their users/{uid} parent doc", async () => {
    await assertFails(getDoc(doc(ownerDb(), `users/${OWNER}`)));
  });
});

describe("server-only collections", () => {
  it("owner can't read their hlConnections doc or list the collection", async () => {
    await assertFails(getDoc(doc(ownerDb(), `hlConnections/${OWNER}_${LOC}`)));
    await assertFails(getDocs(collection(ownerDb(), "hlConnections")));
  });

  it("owner can't read oauthStates", async () => {
    await assertFails(getDoc(doc(ownerDb(), "oauthStates/nonce-1")));
    await assertFails(getDocs(collection(ownerDb(), "oauthStates")));
  });

  it("owner can't create, update or delete hlConnections", async () => {
    const db = ownerDb();
    await assertFails(setDoc(doc(db, `hlConnections/${OWNER}_new`), { uid: OWNER }));
    await assertFails(updateDoc(doc(db, `hlConnections/${OWNER}_${LOC}`), { accessToken: "x" }));
    await assertFails(deleteDoc(doc(db, `hlConnections/${OWNER}_${LOC}`)));
  });

  it("owner can't write oauthStates", async () => {
    await assertFails(setDoc(doc(ownerDb(), "oauthStates/nonce-2"), { uid: OWNER }));
  });

  it("owner can't read or write rateLimits, even their own bucket", async () => {
    const db = ownerDb();
    await assertFails(getDoc(doc(db, `rateLimits/os_${OWNER}`)));
    await assertFails(getDocs(collection(db, "rateLimits")));
    await assertFails(setDoc(doc(db, `rateLimits/os_${OWNER}`), { tokens: 1000, lastRefillMs: 0 }));
  });
});

describe("generation collections", () => {
  it("owner can't read or write locks, quotas or spend, even their own", async () => {
    const db = ownerDb();
    await assertFails(getDoc(doc(db, `locks/${OWNER}`)));
    await assertFails(getDocs(collection(db, "locks")));
    await assertFails(setDoc(doc(db, `locks/${OWNER}`), { generationId: "g2" }));
    await assertFails(getDoc(doc(db, `quotas/gen_${OWNER}_2026-12-07`)));
    await assertFails(getDocs(collection(db, "quotas")));
    await assertFails(setDoc(doc(db, `quotas/gen_${OWNER}_2026-12-07`), { count: 0 }));
    await assertFails(getDoc(doc(db, "spend/2026-12-07")));
    await assertFails(getDocs(collection(db, "spend")));
    await assertFails(setDoc(doc(db, "spend/2026-12-07"), { usd: 0 }));
  });

  // The workspace's "latest messages" query (S7); the emulator doesn't need the composite index.
  const latestMessages = (db: ReturnType<typeof ownerDb>) =>
    query(
      collection(db, `projects/${LIVE}/messages`),
      where("ownerId", "==", OWNER),
      orderBy("createdAt", "desc"),
    );

  it("owner can run the messages query on their own project", async () => {
    await assertSucceeds(getDocs(latestMessages(ownerDb())));
  });

  it("another user can't run the messages query, and the owner can't without the ownerId filter", async () => {
    await assertFails(getDocs(latestMessages(otherDb())));
    await assertFails(getDocs(query(collection(ownerDb(), `projects/${LIVE}/messages`), orderBy("createdAt", "desc"))));
  });

  // The Snapshots sheet's query (S8): latest 20, newest first.
  const latestSnapshots = (db: ReturnType<typeof ownerDb>) =>
    query(
      collection(db, `projects/${LIVE}/snapshots`),
      where("ownerId", "==", OWNER),
      orderBy("createdAt", "desc"),
      limit(20),
    );

  it("owner's snapshots query passes", async () => {
    await assertSucceeds(getDocs(latestSnapshots(ownerDb())));
  });

  it("another user can't run the snapshots query", async () => {
    await assertFails(getDocs(latestSnapshots(otherDb())));
  });
});

describe("projects", () => {
  // The dashboard query (S4 AC5); the emulator doesn't need the composite index.
  const liveProjectsOf = (db: ReturnType<typeof ownerDb>, uid: string) =>
    query(
      collection(db, "projects"),
      where("ownerId", "==", uid),
      where("deletedAt", "==", null),
      orderBy("createdAt", "desc"),
    );

  it("owner can get their own live project", async () => {
    await assertSucceeds(getDoc(doc(ownerDb(), `projects/${LIVE}`)));
  });

  it("owner can list their live projects with ownerId and deletedAt == null filters", async () => {
    const db = ownerDb();
    await assertSucceeds(getDocs(liveProjectsOf(db, OWNER)));
    await assertSucceeds(
      getDocs(query(collection(db, "projects"), where("ownerId", "==", OWNER), where("deletedAt", "==", null))),
    );
  });

  it("owner can't list with only the ownerId filter (could return deleted projects)", async () => {
    await assertFails(getDocs(query(collection(ownerDb(), "projects"), where("ownerId", "==", OWNER))));
  });

  it("owner can't list with only the deletedAt filter (could return other users' projects)", async () => {
    await assertFails(getDocs(query(collection(ownerDb(), "projects"), where("deletedAt", "==", null))));
  });

  it("owner can't list the whole collection", async () => {
    await assertFails(getDocs(collection(ownerDb(), "projects")));
  });

  it("owner can't get a soft-deleted project", async () => {
    await assertFails(getDoc(doc(ownerDb(), `projects/${DELETED}`)));
  });

  it("another user can't get or list the owner's projects", async () => {
    const db = otherDb();
    await assertFails(getDoc(doc(db, `projects/${LIVE}`)));
    await assertFails(getDocs(liveProjectsOf(db, OWNER)));
  });

  it("unauthenticated clients can't get or list projects", async () => {
    const db = anonDb();
    await assertFails(getDoc(doc(db, `projects/${LIVE}`)));
    await assertFails(getDocs(liveProjectsOf(db, OWNER)));
  });

  it("owner can't create, update or delete projects", async () => {
    const db = ownerDb();
    await assertFails(setDoc(doc(db, "projects/p-new"), project(OWNER, null, 4)));
    await assertFails(updateDoc(doc(db, `projects/${LIVE}`), { name: "Renamed" }));
    await assertFails(deleteDoc(doc(db, `projects/${LIVE}`)));
  });

  it("owner can get and list children of their project via the copied ownerId", async () => {
    const db = ownerDb();
    await assertSucceeds(getDoc(doc(db, `projects/${LIVE}/files/f1`)));
    await assertSucceeds(getDocs(query(collection(db, `projects/${LIVE}/files`), where("ownerId", "==", OWNER))));
  });

  it("owner can't list children without the ownerId filter", async () => {
    await assertFails(getDocs(collection(ownerDb(), `projects/${LIVE}/files`)));
  });

  it("another user can't read the owner's project children", async () => {
    const db = otherDb();
    await assertFails(getDoc(doc(db, `projects/${LIVE}/files/f1`)));
    await assertFails(getDocs(query(collection(db, `projects/${LIVE}/files`), where("ownerId", "==", OWNER))));
  });

  it("owner can't read another user's project children", async () => {
    await assertFails(getDoc(doc(ownerDb(), `projects/${OTHERS}/files/f1`)));
  });

  it("owner can't create, update or delete project children", async () => {
    const db = ownerDb();
    await assertFails(setDoc(doc(db, `projects/${LIVE}/files/f2`), { ownerId: OWNER, path: "src/x.ts" }));
    await assertFails(updateDoc(doc(db, `projects/${LIVE}/files/f1`), { path: "src/y.ts" }));
    await assertFails(deleteDoc(doc(db, `projects/${LIVE}/files/f1`)));
  });
});
