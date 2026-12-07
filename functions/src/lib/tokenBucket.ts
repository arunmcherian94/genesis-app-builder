// Token-bucket rate limits (D15d): the gateway per project, POST /v1/oauth/start
// per user. Each key has a bucket of `burst` tokens that refills continuously
// at `perMinute / 60` tokens per second; a request takes one token or is
// refused. Unlike a fixed window, a burst can never reach twice the limit
// across a window edge.
//
// The maths (`decide`) is pure. The Firestore limiter keeps one document per
// key in `rateLimits/{key}` (server-only, D20) and runs read → decide → write
// inside a transaction, so concurrent requests can't spend the same token.
import { Timestamp, type Firestore } from "firebase-admin/firestore";
import type { Request, Response } from "express";

import type { RateLimitConfig } from "../config.js";
import { problem, sendProblem } from "./problem.js";

export type { RateLimitConfig };

/** A bucket as stored: tokens left (fractional) and when they were last counted. */
export interface BucketState {
  tokens: number;
  lastRefillMs: number;
}

interface DecisionBase {
  /** Bucket size (the burst): the `RateLimit-Limit` header. */
  limit: number;
  /** Whole tokens left after this request: `RateLimit-Remaining`. */
  remaining: number;
  /** Seconds until the bucket is full again (rounded up): `RateLimit-Reset`. */
  resetSeconds: number;
}

export type AllowedDecision = DecisionBase & { allowed: true };
export type DeniedDecision = DecisionBase & {
  allowed: false;
  /** Seconds until one token is back (rounded up, at least 1): `Retry-After`. */
  retryAfterSeconds: number;
};
export type RateLimitDecision = AllowedDecision | DeniedDecision;

const MS_PER_SECOND = 1000;
const MS_PER_MINUTE = 60 * MS_PER_SECOND;
/** A request costs one token. */
const COST = 1;

/**
 * Refills the bucket up to `nowMs`, then takes one token if there is one.
 * A missing state is a full bucket. If the clock went backwards, nothing is
 * refilled and `lastRefillMs` keeps the later time, so the skew is never
 * counted twice once the clock catches up. A stored count above `burst`
 * (the limit was lowered) is capped.
 */
export function decide(
  state: BucketState | undefined,
  nowMs: number,
  limit: RateLimitConfig,
): { state: BucketState; decision: RateLimitDecision } {
  const capacity = limit.burst;
  const perMs = limit.perMinute / MS_PER_MINUTE;

  const previous = state ?? { tokens: capacity, lastRefillMs: nowMs };
  const elapsedMs = Math.max(0, nowMs - previous.lastRefillMs);
  const refilled = Math.min(capacity, Math.max(0, previous.tokens) + elapsedMs * perMs);
  const lastRefillMs = Math.max(previous.lastRefillMs, nowMs);

  const allowed = refilled >= COST;
  const tokens = allowed ? refilled - COST : refilled;
  const base: DecisionBase = {
    limit: capacity,
    remaining: Math.floor(tokens),
    resetSeconds: Math.ceil((capacity - tokens) / perMs / MS_PER_SECOND),
  };
  const decision: RateLimitDecision = allowed
    ? { ...base, allowed: true }
    : {
        ...base,
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil((COST - tokens) / perMs / MS_PER_SECOND)),
      };
  return { state: { tokens, lastRefillMs }, decision };
}

/** What callers depend on, so tests can pass a fake. */
export interface RateLimiter {
  /** Takes one token from `key`'s bucket. Firestore errors propagate (no fail-open). */
  take(key: string, limit: RateLimitConfig): Promise<RateLimitDecision>;
}

export const RATE_LIMITS_COLLECTION = "rateLimits";

/**
 * Keys are Firestore document IDs: a prefix per limit plus an ID from our own
 * alphabet, never a "/" (which would make it a path). 1500 bytes is
 * Firestore's own cap on a document ID, and IDs like `__x__` are reserved.
 */
const KEY_RE = /^[A-Za-z0-9_-]{1,1500}$/;
const RESERVED_KEY_RE = /^__.*__$/;

/** The gateway's bucket for one project (S5 AC5). */
export function gatewayProjectKey(projectId: string): string {
  return `gw_${projectId}`;
}

/** The POST /v1/oauth/start bucket for one user. */
export function oauthStartUserKey(uid: string): string {
  return `os_${uid}`;
}

/** A stored document's bucket, or undefined (a full bucket) if missing or malformed. */
function readState(data: Record<string, unknown> | undefined): BucketState | undefined {
  const tokens = data?.tokens;
  const lastRefillMs = data?.lastRefillMs;
  if (typeof tokens !== "number" || !Number.isFinite(tokens)) return undefined;
  if (typeof lastRefillMs !== "number" || !Number.isFinite(lastRefillMs)) return undefined;
  return { tokens, lastRefillMs };
}

/**
 * The Firestore limiter: one transaction per take on `rateLimits/{key}`. A
 * refused take writes nothing (its refilled state equals the stored one), so
 * a flood of refused requests only reads. Known limit (README, D15d): one
 * document sustains about one write per second, enough for a few calls per
 * page load; sharded counters or Redis would be next.
 */
export function firestoreRateLimiter(db: () => Firestore, now: () => number = Date.now): RateLimiter {
  return {
    async take(key, limit) {
      if (!KEY_RE.test(key) || RESERVED_KEY_RE.test(key)) throw new Error("Invalid rate-limit key");
      const firestore = db();
      const ref = firestore.collection(RATE_LIMITS_COLLECTION).doc(key);
      return firestore.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        // Read the clock inside the callback: a retried transaction decides afresh.
        const nowMs = now();
        const { state, decision } = decide(readState(snap.data()), nowMs, limit);
        if (decision.allowed) {
          tx.set(ref, {
            tokens: state.tokens,
            lastRefillMs: state.lastRefillMs,
            updatedAt: Timestamp.fromMillis(nowMs),
          });
        }
        return decision;
      });
    },
  };
}

/** Sets `RateLimit-Limit`, `RateLimit-Remaining`, `RateLimit-Reset`, and `Retry-After` when refused. */
export function setRateLimitHeaders(res: Response, decision: RateLimitDecision): void {
  res.setHeader("RateLimit-Limit", String(decision.limit));
  res.setHeader("RateLimit-Remaining", String(decision.remaining));
  res.setHeader("RateLimit-Reset", String(decision.resetSeconds));
  if (!decision.allowed) res.setHeader("Retry-After", String(decision.retryAfterSeconds));
}

/** Sends the 429 `rate-limited` problem with the rate-limit headers. */
export function sendRateLimited(req: Request, res: Response, decision: DeniedDecision): void {
  setRateLimitHeaders(res, decision);
  sendProblem(
    res,
    problem(req, res, "rate-limited", {
      detail: `Too many requests; try again in ${decision.retryAfterSeconds} seconds.`,
    }),
  );
}
