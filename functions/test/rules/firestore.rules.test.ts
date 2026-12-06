// Firestore rules tests (S3 AC5). Run on the emulator: `npm run test:rules`.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
  type RulesTestEnvironment,
} from "@firebase/rules-unit-testing";
import { collection, deleteDoc, doc, getDoc, getDocs, setDoc, updateDoc } from "firebase/firestore";
import { afterAll, beforeAll, beforeEach, describe, it } from "vitest";

const RULES_PATH = fileURLToPath(new URL("../../../firestore.rules", import.meta.url));

const OWNER = "owner-uid";
const OTHER = "other-uid";
const LOC = "loc-1";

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
});
