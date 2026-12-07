// The run claim and lock transactions against the Firestore emulator (S6 AC3).
// Run: `npm run test:rules`.
import { randomUUID } from "node:crypto";

import { deleteApp, initializeApp, type App } from "firebase-admin/app";
import { getFirestore, Timestamp, type Firestore } from "firebase-admin/firestore";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { firestoreGenerationRepo, quotaDocId, utcDayKey, type ClaimLimits, type GenerationRepo } from "./repo.js";

/** 22:00 UTC: two hours (7200 s) before midnight. */
const NOW = Date.UTC(2026, 11, 7, 22, 0, 0);
const DAY_MS = 24 * 60 * 60 * 1000;
/** A high spend cap, so the shared spend document of NOW's day never blocks these tests. */
const LIMITS: ClaimLimits = { dailyLimit: 20, dailySpendCapUsd: 1_000_000, lockTtlSeconds: 600 };

let app: App;
let db: Firestore;
let nowMs: number;
let repo: GenerationRepo;

beforeAll(() => {
  if (!process.env.FIRESTORE_EMULATOR_HOST) throw new Error("Run with `npm run test:rules` (needs the emulator)");
  process.env.METADATA_SERVER_DETECTION ??= "none";
  app = initializeApp({ projectId: "demo-genesis" }, `generation-lock-test-${randomUUID()}`);
  db = getFirestore(app);
  repo = firestoreGenerationRepo(() => db, () => new Date(nowMs));
});

afterAll(async () => {
  await deleteApp(app);
});

// Each test uses its own uid, so no clearing is needed.
let uid: string;
beforeEach(() => {
  uid = `u-${randomUUID()}`;
  nowMs = NOW;
});

const claim = (generationId: string, limits: ClaimLimits = LIMITS) =>
  repo.claimRun({ uid, projectId: "p1", generationId, limits });

async function quotaCount(atMs = NOW): Promise<number | undefined> {
  return (await db.doc(`quotas/${quotaDocId(uid, atMs)}`).get()).get("count") as number | undefined;
}

describe("peekLock", () => {
  it("is true for a live lock, false for none or an expired one", async () => {
    expect(await repo.peekLock(uid)).toBe(false);
    await claim("g1");
    expect(await repo.peekLock(uid)).toBe(true);
    nowMs = NOW + 600_001;
    expect(await repo.peekLock(uid)).toBe(false);
  });
});

describe("claimRun", () => {
  it("writes the lock and counts the run", async () => {
    expect(await claim("g1")).toEqual({ ok: true });
    expect((await db.doc(`locks/${uid}`).get()).data()).toEqual({
      generationId: "g1",
      projectId: "p1",
      expiresAt: Timestamp.fromMillis(NOW + 600_000),
      createdAt: Timestamp.fromMillis(NOW),
    });
    expect(await quotaCount()).toBe(1);
  });

  it("second claim while locked → generation-in-progress", async () => {
    expect(await claim("g1")).toEqual({ ok: true });
    nowMs = NOW + 599_000;
    expect(await claim("g2")).toEqual({ ok: false, kind: "generation-in-progress" });
    expect((await db.doc(`locks/${uid}`).get()).get("generationId")).toBe("g1");
  });

  it("expired lock is taken over", async () => {
    expect(await claim("g1")).toEqual({ ok: true });
    nowMs = NOW + 600_000;
    expect(await claim("g2")).toEqual({ ok: true });
    expect((await db.doc(`locks/${uid}`).get()).get("generationId")).toBe("g2");
    // The dead run can no longer release the new run's lock.
    expect(await repo.releaseLock(uid, "g1")).toBe(false);
    expect((await db.doc(`locks/${uid}`).get()).exists).toBe(true);
  });

  it("two concurrent claims → exactly one wins", async () => {
    const results = await Promise.all([claim("g1"), claim("g2")]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok)).toEqual([{ ok: false, kind: "generation-in-progress" }]);
    expect(await quotaCount()).toBe(1);
  });

  it("daily limit reached → rate-limited with retry to midnight UTC", async () => {
    await db.doc(`quotas/${quotaDocId(uid, NOW)}`).set({ count: LIMITS.dailyLimit });
    expect(await claim("g1")).toEqual({ ok: false, kind: "rate-limited", retryAfterSeconds: 7200 });
    expect((await db.doc(`locks/${uid}`).get()).exists).toBe(false);

    // A new UTC day has a fresh count.
    nowMs = NOW + 2 * 60 * 60 * 1000;
    expect(await claim("g2")).toEqual({ ok: true });
    expect(await quotaCount(nowMs)).toBe(1);
  });

  it("spend cap reached → spend-cap-reached", async () => {
    // A day of its own: the spend document is shared by every user.
    nowMs = NOW + 30 * DAY_MS;
    await db.doc(`spend/${utcDayKey(nowMs)}`).set({ usd: 5 });
    const limits = { ...LIMITS, dailySpendCapUsd: 5 };
    expect(await claim("g1", limits)).toEqual({ ok: false, kind: "spend-cap-reached", retryAfterSeconds: 7200 });
    expect(await claim("g1", { ...limits, dailySpendCapUsd: 5.01 })).toEqual({ ok: true });
  });

  it("failed claim doesn't consume quota", async () => {
    expect(await claim("g1")).toEqual({ ok: true });
    expect(await claim("g2")).toMatchObject({ ok: false });
    expect(await quotaCount()).toBe(1);

    await repo.releaseLock(uid, "g1");
    const atLimit = { ...LIMITS, dailyLimit: 1 };
    expect(await claim("g3", atLimit)).toMatchObject({ ok: false, kind: "rate-limited" });
    expect(await quotaCount()).toBe(1);
  });
});

describe("releaseLock", () => {
  it("release only removes own lock", async () => {
    expect(await claim("g1")).toEqual({ ok: true });
    expect(await repo.releaseLock(uid, "other")).toBe(false);
    expect((await db.doc(`locks/${uid}`).get()).exists).toBe(true);

    expect(await repo.releaseLock(uid, "g1")).toBe(true);
    expect((await db.doc(`locks/${uid}`).get()).exists).toBe(false);
    expect(await repo.releaseLock(uid, "g1")).toBe(false);
    // Free again: the next run claims at once.
    expect(await claim("g2")).toEqual({ ok: true });
  });
});

describe("addSpend", () => {
  it("concurrent adds all count, on today's UTC document", async () => {
    // A day of its own: the spend document is shared by every user.
    nowMs = NOW + 40 * DAY_MS;
    await Promise.all([repo.addSpend(0.25), repo.addSpend(0.5), repo.addSpend(0.25), repo.addSpend(0)]);
    expect((await db.doc(`spend/${utcDayKey(nowMs)}`).get()).data()).toEqual({ usd: 1 });
    await expect(repo.addSpend(-1)).rejects.toThrow();
    await expect(repo.addSpend(Number.NaN)).rejects.toThrow();
  });
});
