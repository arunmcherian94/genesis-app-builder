import { describe, expect, it } from "vitest";

import { CircuitBreaker, type BreakerTicket, type CallOutcome } from "./breaker.js";

const THRESHOLD = 3;
const COOLDOWN_S = 30;

function setup() {
  let now = Date.parse("2026-12-07T10:00:00Z");
  const breaker = new CircuitBreaker({ failureThreshold: THRESHOLD, cooldownSeconds: COOLDOWN_S, now: () => now });
  const advance = (ms: number) => {
    now += ms;
  };
  /** Acquires and records one call; returns the ticket (throws if refused). */
  const call = (key: string, outcome: CallOutcome): BreakerTicket => {
    const decision = breaker.acquire(key);
    if (!decision.allowed) throw new Error(`refused ${key}`);
    breaker.record(decision.ticket, outcome);
    return decision.ticket;
  };
  const fail = (key: string, times: number) => {
    for (let i = 0; i < times; i++) call(key, "failure");
  };
  return { breaker, advance, call, fail };
}

describe("CircuitBreaker", () => {
  it("stays closed below the threshold and opens at it", () => {
    const { breaker, fail } = setup();
    fail("loc-1", THRESHOLD - 1);
    expect(breaker.acquire("loc-1").allowed).toBe(true);
    fail("loc-1", 1);
    expect(breaker.acquire("loc-1")).toEqual({ allowed: false, retryAfterSeconds: COOLDOWN_S });
  });

  it("only counts consecutive failures: a success resets the count", () => {
    const { breaker, call, fail } = setup();
    fail("loc-1", THRESHOLD - 1);
    call("loc-1", "success");
    fail("loc-1", THRESHOLD - 1);
    expect(breaker.acquire("loc-1").allowed).toBe(true);
  });

  it("fails fast with the remaining cooldown, rounded up", () => {
    const { breaker, advance, fail } = setup();
    fail("loc-1", THRESHOLD);
    advance(10_500);
    expect(breaker.acquire("loc-1")).toEqual({ allowed: false, retryAfterSeconds: 20 });
    advance(19_400);
    expect(breaker.acquire("loc-1")).toEqual({ allowed: false, retryAfterSeconds: 1 });
  });

  it("after the cooldown lets exactly one trial through", () => {
    const { breaker, advance, fail } = setup();
    fail("loc-1", THRESHOLD);
    advance(COOLDOWN_S * 1000);
    const first = breaker.acquire("loc-1");
    expect(first).toEqual({ allowed: true, ticket: { key: "loc-1", trial: true } });
    // A second concurrent caller is turned away while the trial runs.
    expect(breaker.acquire("loc-1")).toEqual({ allowed: false, retryAfterSeconds: 1 });
  });

  it("a successful trial closes and resets the breaker", () => {
    const { breaker, advance, call, fail } = setup();
    fail("loc-1", THRESHOLD);
    advance(COOLDOWN_S * 1000);
    call("loc-1", "success");
    expect(breaker.acquire("loc-1").allowed).toBe(true);
    fail("loc-1", THRESHOLD - 1); // count starts from zero again
    expect(breaker.acquire("loc-1").allowed).toBe(true);
  });

  it("a failed trial re-opens for a full cooldown", () => {
    const { breaker, advance, call, fail } = setup();
    fail("loc-1", THRESHOLD);
    advance(COOLDOWN_S * 1000);
    call("loc-1", "failure");
    expect(breaker.acquire("loc-1")).toEqual({ allowed: false, retryAfterSeconds: COOLDOWN_S });
  });

  it("a 429 is neutral: it neither counts nor resets", () => {
    const { breaker, call, fail } = setup();
    fail("loc-1", THRESHOLD - 1);
    for (let i = 0; i < 10; i++) call("loc-1", "neutral");
    expect(breaker.acquire("loc-1").allowed).toBe(true);
    fail("loc-1", 1);
    expect(breaker.acquire("loc-1").allowed).toBe(false);
  });

  it("a neutral trial frees the slot for the next trial", () => {
    const { breaker, advance, call, fail } = setup();
    fail("loc-1", THRESHOLD);
    advance(COOLDOWN_S * 1000);
    call("loc-1", "neutral");
    expect(breaker.acquire("loc-1")).toEqual({ allowed: true, ticket: { key: "loc-1", trial: true } });
  });

  it("late results of calls started before opening change nothing", () => {
    const { breaker, advance, fail } = setup();
    const late = breaker.acquire("loc-1");
    fail("loc-1", THRESHOLD);
    if (!late.allowed) throw new Error("expected allowed");
    breaker.record(late.ticket, "success"); // while open
    expect(breaker.acquire("loc-1").allowed).toBe(false);
    advance(COOLDOWN_S * 1000);
    const trial = breaker.acquire("loc-1");
    breaker.record(late.ticket, "success"); // while half-open, not the trial
    expect(trial.allowed).toBe(true);
    expect(breaker.acquire("loc-1").allowed).toBe(false); // trial still in flight
  });

  it("other locations are unaffected", () => {
    const { breaker, fail } = setup();
    fail("loc-1", THRESHOLD);
    expect(breaker.acquire("loc-1").allowed).toBe(false);
    expect(breaker.acquire("loc-2")).toEqual({ allowed: true, ticket: { key: "loc-2", trial: false } });
  });
});
