// Firestore access for generation runs (S6 AC3, AC9, AC10). The only module
// of the workflow that touches Firestore, so service.ts can be tested with a
// fake repo.
//
// Server-only documents (no rule, so the catch-all denies the browser):
//   locks/{uid}                         { generationId, projectId, expiresAt, createdAt }
//   quotas/gen_{uid}_{yyyy-mm-dd UTC}   { count }   generations started that day
//   spend/{yyyy-mm-dd UTC}              { usd }     estimated USD, all users
//
// Days are UTC days (spec small call a), so every limit resets at 00:00 UTC.
import { Timestamp, type DocumentData, type Firestore } from "firebase-admin/firestore";

/** Schema version of the browser-read documents this module writes (additive changes only). */
export const GENERATION_SCHEMA_VERSION = 1;

export const LOCKS_COLLECTION = "locks";
export const QUOTAS_COLLECTION = "quotas";
export const SPEND_COLLECTION = "spend";

const MS_PER_SECOND = 1000;
const MS_PER_DAY = 24 * 60 * 60 * MS_PER_SECOND;

/** The UTC day of `nowMs`, as `yyyy-mm-dd`. */
export function utcDayKey(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

/** Seconds until the next 00:00 UTC, rounded up, at least 1 (a `Retry-After` value). */
export function secondsToNextUtcMidnight(nowMs: number): number {
  const nextMidnightMs = (Math.floor(nowMs / MS_PER_DAY) + 1) * MS_PER_DAY;
  return Math.max(1, Math.ceil((nextMidnightMs - nowMs) / MS_PER_SECOND));
}

/** The document ID of a user's generation count for the UTC day of `nowMs`. */
export function quotaDocId(uid: string, nowMs: number): string {
  return `gen_${uid}_${utcDayKey(nowMs)}`;
}

export interface ClaimLimits {
  /** Generations per user per UTC day (GENERATION_DAILY_LIMIT). */
  dailyLimit: number;
  /** Estimated USD per UTC day, all users together (GENERATION_DAILY_SPEND_CAP_USD). */
  dailySpendCapUsd: number;
  /** Lifetime of the lock (GENERATION_LOCK_TTL_SECONDS). */
  lockTtlSeconds: number;
}

export interface ClaimInput {
  uid: string;
  projectId: string;
  generationId: string;
  limits: ClaimLimits;
}

export type ClaimResult =
  | { ok: true }
  | { ok: false; kind: "generation-in-progress" }
  | { ok: false; kind: "rate-limited" | "spend-cap-reached"; retryAfterSeconds: number };

export interface GenerationRepo {
  /**
   * Claims the user's run in one transaction over the lock, the day quota and
   * the day's spend. Checked in that order: a live lock (another run), the
   * quota reached, the spend cap reached. On success it writes the lock and
   * counts the run in the quota. A failed claim writes nothing, so it never
   * consumes quota. An expired lock (a run that died without releasing) is
   * taken over. The hourly token bucket is not here: the caller takes it
   * with the shared rate limiter.
   */
  claimRun(input: ClaimInput): Promise<ClaimResult>;
  /** Deletes the lock if it still belongs to `generationId`; false when it doesn't (or is gone). */
  releaseLock(uid: string, generationId: string): Promise<boolean>;
}

function finiteNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/** Epoch ms of a lock's expiry; a lock without one counts as expired. */
function lockExpiryMs(data: DocumentData | undefined): number {
  const expiresAt: unknown = data?.expiresAt;
  return expiresAt instanceof Timestamp ? expiresAt.toMillis() : 0;
}

/** `db` is a getter so firebase-admin initialises on first use, not at import. */
export function firestoreGenerationRepo(db: () => Firestore, now: () => Date = () => new Date()): GenerationRepo {
  return {
    async claimRun({ uid, projectId, generationId, limits }) {
      const fs = db();
      const lockRef = fs.collection(LOCKS_COLLECTION).doc(uid);
      return fs.runTransaction(async (tx) => {
        // Read the clock inside the callback: a retried transaction decides afresh.
        const nowMs = now().getTime();
        const quotaRef = fs.collection(QUOTAS_COLLECTION).doc(quotaDocId(uid, nowMs));
        const spendRef = fs.collection(SPEND_COLLECTION).doc(utcDayKey(nowMs));
        const [lock, quota, spend] = await tx.getAll(lockRef, quotaRef, spendRef);

        if (lockExpiryMs(lock?.data()) > nowMs) return { ok: false, kind: "generation-in-progress" } as const;
        const count = finiteNumber(quota?.get("count"));
        if (count >= limits.dailyLimit) {
          return { ok: false, kind: "rate-limited", retryAfterSeconds: secondsToNextUtcMidnight(nowMs) } as const;
        }
        if (finiteNumber(spend?.get("usd")) >= limits.dailySpendCapUsd) {
          return { ok: false, kind: "spend-cap-reached", retryAfterSeconds: secondsToNextUtcMidnight(nowMs) } as const;
        }

        tx.set(lockRef, {
          generationId,
          projectId,
          expiresAt: Timestamp.fromMillis(nowMs + limits.lockTtlSeconds * MS_PER_SECOND),
          createdAt: Timestamp.fromMillis(nowMs),
        });
        tx.set(quotaRef, { count: count + 1 });
        return { ok: true } as const;
      });
    },

    async releaseLock(uid, generationId) {
      const fs = db();
      const ref = fs.collection(LOCKS_COLLECTION).doc(uid);
      return fs.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        if (snap.get("generationId") !== generationId) return false;
        tx.delete(ref);
        return true;
      });
    },
  };
}
