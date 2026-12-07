// The Firestore rate limiter's transaction against the Firestore emulator.
// Run: `npm run test:rules`.
import { randomUUID } from "node:crypto";

import { deleteApp, initializeApp, type App } from "firebase-admin/app";
import { getFirestore, type Firestore } from "firebase-admin/firestore";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { firestoreRateLimiter, type RateLimitConfig, type RateLimiter } from "./tokenBucket.js";

const NOW = 1_800_000_000_000;
/** A slow refill, so no token comes back while a test runs on the pinned clock. */
const LIMIT: RateLimitConfig = { perMinute: 1, burst: 3 };

let app: App;
let db: Firestore;
let limiter: RateLimiter;

beforeAll(() => {
  if (!process.env.FIRESTORE_EMULATOR_HOST) throw new Error("Run with `npm run test:rules` (needs the emulator)");
  process.env.METADATA_SERVER_DETECTION ??= "none";
  app = initializeApp({ projectId: "demo-genesis" }, `token-bucket-test-${randomUUID()}`);
  db = getFirestore(app);
  limiter = firestoreRateLimiter(() => db, () => NOW);
});

afterAll(async () => {
  await deleteApp(app);
});

// Each test uses its own keys, so no clearing is needed.
let key: string;
beforeEach(() => {
  key = `test_${randomUUID()}`;
});

describe("firestoreRateLimiter", () => {
  it("two concurrent takes never exceed the bucket", async () => {
    const decisions = await Promise.all(Array.from({ length: 10 }, () => limiter.take(key, LIMIT)));

    expect(decisions.filter((d) => d.allowed)).toHaveLength(LIMIT.burst);
    const denied = decisions.filter((d) => !d.allowed);
    expect(denied).toHaveLength(10 - LIMIT.burst);
    for (const d of denied) expect(d).toMatchObject({ remaining: 0, retryAfterSeconds: 60 });

    const stored = (await db.doc(`rateLimits/${key}`).get()).data();
    expect(stored).toMatchObject({ tokens: 0, lastRefillMs: NOW });
  });

  it("keys are independent", async () => {
    const other = `${key}_other`;
    for (let i = 0; i < LIMIT.burst; i++) await limiter.take(key, LIMIT);
    expect((await limiter.take(key, LIMIT)).allowed).toBe(false);

    expect(await limiter.take(other, LIMIT)).toMatchObject({ allowed: true, remaining: LIMIT.burst - 1 });
  });

  it("refills from the stored state as time passes", async () => {
    let nowMs = NOW;
    const clocked = firestoreRateLimiter(() => db, () => nowMs);
    for (let i = 0; i < LIMIT.burst; i++) await clocked.take(key, LIMIT);
    expect((await clocked.take(key, LIMIT)).allowed).toBe(false);

    // One minute later, one token is back.
    nowMs += 60_000;
    expect(await clocked.take(key, LIMIT)).toMatchObject({ allowed: true, remaining: 0 });
    expect((await clocked.take(key, LIMIT)).allowed).toBe(false);
  });
});
