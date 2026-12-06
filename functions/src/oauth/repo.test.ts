// The OAuth repo's Firestore transactions (one-time state, connection save
// with the per-user cap) against the Firestore emulator. Run: `npm run test:rules`.
import { randomUUID } from "node:crypto";

import { deleteApp, initializeApp, type App } from "firebase-admin/app";
import { getFirestore, Timestamp, type Firestore } from "firebase-admin/firestore";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { firestoreOAuthRepo, type ConnectionInput, type OAuthRepo } from "./repo.js";

const NOW = 1_800_000_000_000;

let app: App;
let db: Firestore;
let repo: OAuthRepo;

beforeAll(() => {
  if (!process.env.FIRESTORE_EMULATOR_HOST) throw new Error("Run with `npm run test:rules` (needs the emulator)");
  process.env.METADATA_SERVER_DETECTION ??= "none";
  app = initializeApp({ projectId: "demo-genesis" }, `repo-test-${randomUUID()}`);
  db = getFirestore(app);
  repo = firestoreOAuthRepo(() => db);
});

afterAll(async () => {
  await deleteApp(app);
});

// Each test uses its own uid and nonces, so no clearing is needed.
let uid: string;
beforeEach(() => {
  uid = `u-${randomUUID()}`;
});

describe("createState / consumeState", () => {
  it("consumes a nonce once; the second consume fails", async () => {
    const nonce = randomUUID();
    await repo.createState(nonce, uid, NOW + 60_000);
    expect(await repo.consumeState(nonce, uid, NOW)).toBe(true);
    expect(await repo.consumeState(nonce, uid, NOW)).toBe(false);
    const doc = (await db.doc(`oauthStates/${nonce}`).get()).data();
    expect((doc?.usedAt as Timestamp).toMillis()).toBe(NOW);
  });

  it("two concurrent consumes: exactly one wins", async () => {
    const nonce = randomUUID();
    await repo.createState(nonce, uid, NOW + 60_000);
    const results = await Promise.all([repo.consumeState(nonce, uid, NOW), repo.consumeState(nonce, uid, NOW)]);
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  it("rejects another uid, an expired nonce and an unknown nonce, changing nothing", async () => {
    const nonce = randomUUID();
    await repo.createState(nonce, uid, NOW + 60_000);
    expect(await repo.consumeState(nonce, "someone-else", NOW)).toBe(false);
    expect(await repo.consumeState(nonce, uid, NOW + 60_000)).toBe(false); // exactly at expiry
    expect(await repo.consumeState(randomUUID(), uid, NOW)).toBe(false);
    expect((await db.doc(`oauthStates/${nonce}`).get()).get("usedAt")).toBeNull();
    // Still usable by its owner in time.
    expect(await repo.consumeState(nonce, uid, NOW)).toBe(true);
  });

  it("refuses to overwrite an existing nonce", async () => {
    const nonce = randomUUID();
    await repo.createState(nonce, uid, NOW + 60_000);
    await expect(repo.createState(nonce, "attacker", NOW + 60_000)).rejects.toThrow();
    expect((await db.doc(`oauthStates/${nonce}`).get()).get("uid")).toBe(uid);
  });
});

describe("saveConnection", () => {
  const input = (locationId: string, over: Partial<ConnectionInput> = {}): ConnectionInput => ({
    uid,
    locationId,
    companyId: "co-1",
    accessToken: `at-${locationId}`,
    refreshToken: `rt-${locationId}`,
    expiresAtMs: NOW + 86_399_000,
    scopes: ["contacts.readonly"],
    locationName: `Name ${locationId}`,
    ...over,
  });

  it("writes the connection and the browser-visible location together", async () => {
    expect(await repo.saveConnection(input("loc-1"), 10, NOW)).toBe("saved");
    const conn = (await db.doc(`hlConnections/${uid}_loc-1`).get()).data();
    expect(conn).toMatchObject({
      uid,
      locationId: "loc-1",
      companyId: "co-1",
      accessToken: "at-loc-1",
      refreshToken: "rt-loc-1",
      scopes: ["contacts.readonly"],
      status: "connected",
      refreshLockUntil: null,
      refreshLockId: null,
    });
    expect((conn?.expiresAt as Timestamp).toMillis()).toBe(NOW + 86_399_000);
    const loc = (await db.doc(`users/${uid}/locations/loc-1`).get()).data();
    expect(loc).toMatchObject({ locationName: "Name loc-1", status: "connected", schemaVersion: 1 });
    // No tokens in the browser-visible document.
    expect(JSON.stringify(loc)).not.toContain("at-loc-1");
  });

  it("reconnect replaces tokens, clears needs_reconnect and a held lock, keeps connectedAt", async () => {
    await repo.saveConnection(input("loc-1"), 10, NOW);
    await db.doc(`hlConnections/${uid}_loc-1`).update({
      status: "needs_reconnect",
      refreshLockId: "stuck",
      refreshLockUntil: Timestamp.fromMillis(NOW + 10_000),
    });
    await db.doc(`users/${uid}/locations/loc-1`).update({ status: "needs_reconnect" });

    const later = NOW + 5000;
    expect(await repo.saveConnection(input("loc-1", { accessToken: "at-2", refreshToken: "rt-2" }), 10, later)).toBe(
      "saved",
    );
    const conn = (await db.doc(`hlConnections/${uid}_loc-1`).get()).data();
    expect(conn).toMatchObject({
      accessToken: "at-2",
      refreshToken: "rt-2",
      status: "connected",
      refreshLockId: null,
      refreshLockUntil: null,
    });
    expect((conn?.connectedAt as Timestamp).toMillis()).toBe(NOW);
    expect((conn?.updatedAt as Timestamp).toMillis()).toBe(later);
    expect((await db.doc(`users/${uid}/locations/loc-1`).get()).get("status")).toBe("connected");
  });

  it("enforces the cap on new sub-accounts but allows reconnecting one at the cap", async () => {
    expect(await repo.saveConnection(input("loc-1"), 2, NOW)).toBe("saved");
    expect(await repo.saveConnection(input("loc-2"), 2, NOW)).toBe("saved");
    expect(await repo.saveConnection(input("loc-3"), 2, NOW)).toBe("limit_reached");
    // Nothing written for the refused one.
    expect((await db.doc(`hlConnections/${uid}_loc-3`).get()).exists).toBe(false);
    expect((await db.doc(`users/${uid}/locations/loc-3`).get()).exists).toBe(false);

    expect(await repo.saveConnection(input("loc-1", { accessToken: "at-again" }), 2, NOW)).toBe("saved");
    expect((await db.doc(`hlConnections/${uid}_loc-1`).get()).get("accessToken")).toBe("at-again");
    expect((await db.collection(`users/${uid}/locations`).get()).size).toBe(2);
  });

  it("the cap holds under concurrent connects of different sub-accounts", async () => {
    await repo.saveConnection(input("loc-1"), 2, NOW);
    const results = await Promise.all([
      repo.saveConnection(input("loc-2"), 2, NOW),
      repo.saveConnection(input("loc-3"), 2, NOW),
    ]);
    expect(results.filter((r) => r === "saved")).toHaveLength(1);
    expect((await db.collection(`users/${uid}/locations`).get()).size).toBe(2);
  });
});
