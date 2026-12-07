// Read retries for HighLevel calls (D15e): exponential backoff with full
// jitter, `Retry-After` honoured, all inside one overall deadline. Pure: the
// clock, the randomness and the sleep are injected, so tests run instantly.
//
// Only reads are ever retried. A write that timed out may still have landed,
// and a second try could repeat it, so the runner makes exactly one attempt
// for anything that isn't a read.

import type { OperationRisk } from "./spec/index.js";

/** How one attempt ended, as far as retrying is concerned. */
export type AttemptOutcome =
  | { kind: "response"; status: number; retryAfterMs?: number | undefined }
  | { kind: "timeout" }
  | { kind: "network" };

export interface RetryPolicy {
  /** Most attempts, the first included (config.gateway.readRetryMaxAttempts). */
  maxAttempts: number;
  /** Cap of the first retry's random wait (config.gateway.readRetryBaseDelayMs). */
  baseDelayMs: number;
  /** Largest cap of any retry's random wait (config.gateway.readRetryMaxDelayMs). */
  maxDelayMs: number;
}

export interface RetryClock {
  /** Milliseconds since the epoch. */
  now: () => number;
  /** In [0, 1). */
  random: () => number;
  sleep: (ms: number) => Promise<void>;
}

const HTTP_TOO_MANY_REQUESTS = 429;
const HTTP_SERVER_ERROR_MIN = 500;
const HTTP_SERVER_ERROR_MAX = 599;
const MS_PER_SECOND = 1000;

/** 429, 5xx, a timeout or a network error; never another 4xx (the same request would fail again). */
export function isRetryable(outcome: AttemptOutcome): boolean {
  if (outcome.kind !== "response") return true;
  const { status } = outcome;
  return status === HTTP_TOO_MANY_REQUESTS || (status >= HTTP_SERVER_ERROR_MIN && status <= HTTP_SERVER_ERROR_MAX);
}

/**
 * Full-jitter backoff before retry number `retry` (1 for the first retry):
 * a random wait in [0, min(maxDelay, base * 2^(retry-1))).
 */
export function backoffDelay(retry: number, policy: RetryPolicy, random: () => number): number {
  const cap = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** (retry - 1));
  return random() * cap;
}

/**
 * A `Retry-After` header in milliseconds: delay-seconds or an HTTP-date
 * (RFC 9110 §10.2.3). A date in the past is 0. Anything else is undefined.
 */
export function parseRetryAfter(value: string | null | undefined, nowMs: number): number | undefined {
  const raw = value?.trim();
  if (!raw) return undefined;
  if (/^\d+$/.test(raw)) return Number(raw) * MS_PER_SECOND;
  // Only an HTTP-date (it always names a weekday and "GMT"); Date.parse alone
  // would accept loose strings like "1".
  if (!/^[A-Za-z]{3},\s.+\sGMT$/.test(raw)) return undefined;
  const at = Date.parse(raw);
  return Number.isNaN(at) ? undefined : Math.max(0, at - nowMs);
}

export interface RetryResult<T> {
  /** The last attempt's result (the successful one, or the last failure). */
  result: T;
  attempts: number;
}

/**
 * Runs `attempt` until its outcome is not retryable, the attempts run out, or
 * the next wait would end past `deadlineAt`; returns the last result. Each
 * attempt is given its number (from 1). Before a retry it waits the
 * response's `Retry-After` when present, otherwise the jittered backoff.
 * For anything but a read it makes exactly one attempt.
 */
export async function runWithRetry<T extends { outcome: AttemptOutcome }>(
  risk: OperationRisk | "write",
  attempt: (n: number) => Promise<T>,
  options: { policy: RetryPolicy; deadlineAt: number; clock: RetryClock },
): Promise<RetryResult<T>> {
  const { policy, deadlineAt, clock } = options;
  const maxAttempts = risk === "read" ? policy.maxAttempts : 1;

  let n = 1;
  let result = await attempt(n);
  while (n < maxAttempts && isRetryable(result.outcome)) {
    const retryAfterMs = result.outcome.kind === "response" ? result.outcome.retryAfterMs : undefined;
    const wait = retryAfterMs ?? backoffDelay(n, policy, clock.random);
    // A wait that ends at or past the deadline leaves no time for the call.
    if (clock.now() + wait >= deadlineAt) break;
    await clock.sleep(wait);
    n += 1;
    result = await attempt(n);
  }
  return { result, attempts: n };
}
