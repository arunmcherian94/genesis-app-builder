// Token-bucket maths and helpers, pure (no emulator). The Firestore
// transaction is covered by tokenBucket.emulator.test.ts.
import type { Response } from "express";
import { describe, expect, it, vi } from "vitest";

import {
  decide,
  firestoreRateLimiter,
  gatewayProjectKey,
  oauthStartUserKey,
  setRateLimitHeaders,
  type BucketState,
  type RateLimitConfig,
  type RateLimitDecision,
} from "./tokenBucket.js";

const NOW = 1_800_000_000_000;
/** One token per second, bucket of 3. */
const LIMIT: RateLimitConfig = { perMinute: 60, burst: 3 };

/** Takes `n` times at `nowMs`, threading the state; returns the last result. */
function takeTimes(n: number, state: BucketState | undefined, nowMs: number, limit = LIMIT) {
  let current = state;
  let decision: RateLimitDecision | undefined;
  for (let i = 0; i < n; i++) {
    const out = decide(current, nowMs, limit);
    current = out.state;
    decision = out.decision;
  }
  if (decision === undefined || current === undefined) throw new Error("n must be at least 1");
  return { state: current, decision };
}

describe("decide", () => {
  it("starts full: a missing state allows and leaves burst - 1", () => {
    const { state, decision } = decide(undefined, NOW, LIMIT);
    expect(decision).toEqual({ allowed: true, limit: 3, remaining: 2, resetSeconds: 1 });
    expect(state).toEqual({ tokens: 2, lastRefillMs: NOW });
  });

  it("allows the burst at once, then denies", () => {
    const burst = takeTimes(3, undefined, NOW);
    expect(burst.decision).toMatchObject({ allowed: true, remaining: 0, resetSeconds: 3 });

    const denied = decide(burst.state, NOW, LIMIT);
    expect(denied.decision).toEqual({
      allowed: false,
      limit: 3,
      remaining: 0,
      resetSeconds: 3,
      retryAfterSeconds: 1,
    });
    // A refusal spends nothing.
    expect(denied.state).toEqual(burst.state);
  });

  it("refills continuously over time", () => {
    const empty = takeTimes(3, undefined, NOW).state;
    // 1.5 s later: 1.5 tokens, so one take is allowed and half a token is left.
    const later = decide(empty, NOW + 1500, LIMIT);
    expect(later.decision).toMatchObject({ allowed: true, remaining: 0 });
    expect(later.state.tokens).toBeCloseTo(0.5);
    // Half a token is not enough; it is back in 0.5 s, rounded up to 1.
    const again = decide(later.state, NOW + 1500, LIMIT);
    expect(again.decision).toMatchObject({ allowed: false, retryAfterSeconds: 1, resetSeconds: 3 });
  });

  it("rounds Retry-After and RateLimit-Reset up to whole seconds", () => {
    // One token per 6 s, bucket of 2.
    const slow: RateLimitConfig = { perMinute: 10, burst: 2 };
    const empty: BucketState = { tokens: 0, lastRefillMs: NOW };

    const atOnce = decide(empty, NOW, slow).decision;
    expect(atOnce).toMatchObject({ allowed: false, retryAfterSeconds: 6, resetSeconds: 12 });

    const oneMsLater = decide(empty, NOW + 1, slow).decision;
    expect(oneMsLater).toMatchObject({ allowed: false, retryAfterSeconds: 6, resetSeconds: 12 });

    const almost = decide(empty, NOW + 5999, slow).decision;
    expect(almost).toMatchObject({ allowed: false, retryAfterSeconds: 1, resetSeconds: 7 });
  });

  it("Retry-After is at least 1 second", () => {
    const nearlyOne: BucketState = { tokens: 0.999_999, lastRefillMs: NOW };
    expect(decide(nearlyOne, NOW, LIMIT).decision).toMatchObject({ allowed: false, retryAfterSeconds: 1 });
  });

  it("never holds more than the burst", () => {
    // An hour idle refills only up to the bucket size.
    const idle = decide({ tokens: 1, lastRefillMs: NOW }, NOW + 3_600_000, LIMIT);
    expect(idle.decision).toMatchObject({ allowed: true, remaining: 2, resetSeconds: 1 });
    // A stored count above the burst (the limit was lowered) is capped.
    const lowered = decide({ tokens: 50, lastRefillMs: NOW }, NOW, LIMIT);
    expect(lowered.decision).toMatchObject({ allowed: true, remaining: 2 });
    expect(lowered.state.tokens).toBe(2);
  });

  it("treats a negative stored count as empty", () => {
    const { decision } = decide({ tokens: -5, lastRefillMs: NOW }, NOW + 1000, LIMIT);
    expect(decision).toMatchObject({ allowed: true, remaining: 0 });
  });

  it("a clock that goes backwards refills nothing and never counts the skew twice", () => {
    const empty: BucketState = { tokens: 0, lastRefillMs: NOW };
    const behind = decide(empty, NOW - 10_000, LIMIT);
    expect(behind.decision).toMatchObject({ allowed: false, retryAfterSeconds: 1 });
    expect(behind.state).toEqual({ tokens: 0, lastRefillMs: NOW });
    // Back on time: only the time since NOW counts.
    expect(decide(behind.state, NOW + 500, LIMIT).decision).toMatchObject({ allowed: false });
    expect(decide(behind.state, NOW + 1000, LIMIT).decision).toMatchObject({ allowed: true });
  });
});

describe("keys", () => {
  it("prefix the limit and keep the ID", () => {
    expect(gatewayProjectKey("abc123")).toBe("gw_abc123");
    expect(oauthStartUserKey("uid-1")).toBe("os_uid-1");
  });

  it("the Firestore limiter refuses a key that isn't a plain document ID", async () => {
    const db = vi.fn(() => {
      throw new Error("Firestore must not be reached");
    });
    const limiter = firestoreRateLimiter(db);
    for (const key of ["a/b", "", "__reserved__", "a.b"]) {
      await expect(limiter.take(key, LIMIT)).rejects.toThrow("Invalid rate-limit key");
    }
    expect(db).not.toHaveBeenCalled();
  });
});

describe("setRateLimitHeaders", () => {
  function fakeRes() {
    const headers: Record<string, string> = {};
    const res = { setHeader: (name: string, value: string) => (headers[name] = value) };
    return { res: res as unknown as Response, headers };
  }

  it("sets the three RateLimit headers, and Retry-After only when denied", () => {
    const allowed = fakeRes();
    setRateLimitHeaders(allowed.res, { allowed: true, limit: 3, remaining: 2, resetSeconds: 1 });
    expect(allowed.headers).toEqual({ "RateLimit-Limit": "3", "RateLimit-Remaining": "2", "RateLimit-Reset": "1" });

    const denied = fakeRes();
    setRateLimitHeaders(denied.res, { allowed: false, limit: 3, remaining: 0, resetSeconds: 3, retryAfterSeconds: 1 });
    expect(denied.headers).toEqual({
      "RateLimit-Limit": "3",
      "RateLimit-Remaining": "0",
      "RateLimit-Reset": "3",
      "Retry-After": "1",
    });
  });
});
