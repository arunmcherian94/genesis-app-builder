import { describe, expect, it, vi } from "vitest";

import {
  backoffDelay,
  isRetryable,
  parseRetryAfter,
  runWithRetry,
  type AttemptOutcome,
  type RetryPolicy,
} from "./retry.js";

const POLICY: RetryPolicy = { maxAttempts: 3, baseDelayMs: 100, maxDelayMs: 1000 };
const T0 = Date.parse("2026-12-07T10:00:00Z");

/** A fake clock: sleeping moves time forward instantly. */
function fakeClock(random = () => 0.5) {
  let now = T0;
  const sleep = vi.fn(async (ms: number) => {
    now += ms;
  });
  return { now: () => now, random, sleep };
}

/** An attempt function that returns the given outcomes in order (the last repeats). */
function outcomes(...list: AttemptOutcome[]) {
  return vi.fn(async (n: number) => ({ outcome: list[Math.min(n, list.length) - 1] as AttemptOutcome, n }));
}

const status = (s: number, retryAfterMs?: number): AttemptOutcome => ({ kind: "response", status: s, retryAfterMs });

describe("isRetryable", () => {
  it("retries 429, 5xx, timeouts and network errors, never other 4xx or 2xx", () => {
    for (const s of [429, 500, 502, 503, 504]) expect(isRetryable(status(s)), String(s)).toBe(true);
    expect(isRetryable({ kind: "timeout" })).toBe(true);
    expect(isRetryable({ kind: "network" })).toBe(true);
    for (const s of [200, 400, 401, 403, 404, 422]) expect(isRetryable(status(s)), String(s)).toBe(false);
  });
});

describe("backoffDelay", () => {
  it("stays within full-jitter bounds and the max cap", () => {
    expect(backoffDelay(1, POLICY, () => 0)).toBe(0);
    expect(backoffDelay(1, POLICY, () => 0.999)).toBeLessThan(100);
    expect(backoffDelay(2, POLICY, () => 0.5)).toBe(100); // cap 200
    expect(backoffDelay(3, POLICY, () => 0.5)).toBe(200); // cap 400
    expect(backoffDelay(10, POLICY, () => 0.999)).toBeLessThan(1000); // capped at maxDelay
    for (let retry = 1; retry <= 6; retry++) {
      const d = backoffDelay(retry, POLICY, Math.random);
      expect(d).toBeGreaterThanOrEqual(0);
      expect(d).toBeLessThan(Math.min(1000, 100 * 2 ** (retry - 1)));
    }
  });
});

describe("parseRetryAfter", () => {
  it("reads seconds and HTTP-dates, rejects garbage", () => {
    expect(parseRetryAfter("3", T0)).toBe(3000);
    expect(parseRetryAfter(" 0 ", T0)).toBe(0);
    expect(parseRetryAfter(new Date(T0 + 5000).toUTCString(), T0)).toBe(5000);
    expect(parseRetryAfter(new Date(T0 - 5000).toUTCString(), T0)).toBe(0);
    for (const bad of [null, undefined, "", "soon", "-1", "1.5", "2026-12-07", "Mon, garbage GMT"]) {
      expect(parseRetryAfter(bad, T0), String(bad)).toBeUndefined();
    }
  });
});

describe("runWithRetry", () => {
  const run = (attempt: ReturnType<typeof outcomes>, clock = fakeClock(), deadlineMs = 10_000) =>
    runWithRetry("read", attempt, { policy: POLICY, deadlineAt: T0 + deadlineMs, clock });

  it("stops at the first non-retryable outcome", async () => {
    const attempt = outcomes(status(503), status(200));
    const { result, attempts } = await run(attempt);
    expect(attempts).toBe(2);
    expect(result.outcome).toEqual(status(200));
  });

  it("caps the attempts and returns the last failure", async () => {
    const attempt = outcomes(status(500));
    const clock = fakeClock();
    const { result, attempts } = await run(attempt, clock);
    expect(attempts).toBe(3);
    expect(attempt).toHaveBeenCalledTimes(3);
    expect(result.outcome).toEqual(status(500));
    expect(clock.sleep).toHaveBeenCalledTimes(2);
    expect(clock.sleep.mock.calls.map(([ms]) => ms)).toEqual([50, 100]); // random 0.5 of caps 100, 200
  });

  it("retries timeouts and network errors", async () => {
    const { attempts, result } = await run(outcomes({ kind: "timeout" }, { kind: "network" }, status(200)));
    expect(attempts).toBe(3);
    expect(result.outcome).toEqual(status(200));
  });

  it.each([400, 401, 403, 404, 422])("never retries a %i", async (s) => {
    const attempt = outcomes(status(s), status(200));
    const { attempts } = await run(attempt);
    expect(attempts).toBe(1);
    expect(attempt).toHaveBeenCalledTimes(1);
  });

  it("honours Retry-After instead of the jittered delay", async () => {
    const clock = fakeClock();
    const { attempts } = await run(outcomes(status(429, 3000), status(200)), clock);
    expect(attempts).toBe(2);
    expect(clock.sleep).toHaveBeenCalledWith(3000);
  });

  it("honours a Retry-After given as an HTTP-date", async () => {
    const clock = fakeClock();
    const ms = parseRetryAfter(new Date(T0 + 2000).toUTCString(), clock.now());
    await run(outcomes(status(503, ms), status(200)), clock);
    expect(clock.sleep).toHaveBeenCalledWith(2000);
  });

  it("stops when the next wait would pass the deadline", async () => {
    const clock = fakeClock();
    const attempt = outcomes(status(429, 5000), status(200));
    const { attempts, result } = await run(attempt, clock, 4000);
    expect(attempts).toBe(1);
    expect(result.outcome).toEqual(status(429, 5000));
    expect(clock.sleep).not.toHaveBeenCalled();
  });

  it("counts time spent in attempts against the deadline", async () => {
    const clock = fakeClock(() => 0.99);
    // Each attempt takes 900 ms. After the first (t = 900), a 99 ms wait ends at
    // 999, inside the 1000 ms deadline, so one retry runs; after the second
    // (t = 1899) no wait fits.
    const attempt = vi.fn(async () => {
      await clock.sleep(900);
      return { outcome: status(502) };
    });
    const { attempts } = await runWithRetry("read", attempt, { policy: POLICY, deadlineAt: T0 + 1000, clock });
    expect(attempts).toBe(2);
  });

  it("never retries a write", async () => {
    const attempt = outcomes(status(503), status(200));
    const { attempts } = await runWithRetry("write", attempt, {
      policy: POLICY,
      deadlineAt: T0 + 10_000,
      clock: fakeClock(),
    });
    expect(attempts).toBe(1);
    expect(attempt).toHaveBeenCalledTimes(1);
  });
});
