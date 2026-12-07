// Circuit breaker per HighLevel sub-account (D15e). When a location keeps
// failing (5xx, timeouts, network errors), calls to it fail fast for a
// cooldown instead of each waiting out its retries; then one trial call
// decides whether to close again.
//
// Known limit (spec note b): state lives in memory, per function instance.
// Each instance counts failures on its own, so a failing sub-account trips a
// little later than with shared state, and a new instance starts closed.
//
// It counts call outcomes after retries, not single attempts:
// - failure: the call's final result was a 5xx, a timeout or a network error;
// - success: any 2xx or other 4xx (HighLevel answered), resets the count;
// - neutral: a 429 (HighLevel's rate limit, spec note e), changes nothing.

export type CallOutcome = "success" | "failure" | "neutral";

export interface BreakerOptions {
  /** Consecutive failures that open the breaker (config.gateway.breakerFailureThreshold). */
  failureThreshold: number;
  /** How long it stays open before one trial call (config.gateway.breakerCooldownSeconds). */
  cooldownSeconds: number;
  /** Milliseconds since the epoch; injectable for tests. */
  now?: () => number;
}

/** Permission for one call; hand it back to `record` with the call's outcome. */
export interface BreakerTicket {
  key: string;
  /** True for the single half-open trial call. */
  trial: boolean;
}

export type BreakerDecision =
  | { allowed: true; ticket: BreakerTicket }
  | { allowed: false; retryAfterSeconds: number };

type State =
  | { name: "closed"; failures: number }
  | { name: "open"; until: number }
  | { name: "half-open"; trialInFlight: boolean };

const MS_PER_SECOND = 1000;
/** Retry-After given to callers turned away while a trial is in flight. */
const MIN_RETRY_AFTER_SECONDS = 1;

export class CircuitBreaker {
  private readonly states = new Map<string, State>();
  private readonly threshold: number;
  private readonly cooldownMs: number;
  private readonly now: () => number;

  constructor(options: BreakerOptions) {
    this.threshold = options.failureThreshold;
    this.cooldownMs = options.cooldownSeconds * MS_PER_SECOND;
    this.now = options.now ?? Date.now;
  }

  /** Whether a call to `key` may go ahead. Every allowed call must be recorded. */
  acquire(key: string): BreakerDecision {
    const state = this.states.get(key);
    if (state === undefined || state.name === "closed") {
      return { allowed: true, ticket: { key, trial: false } };
    }
    if (state.name === "open") {
      const remainingMs = state.until - this.now();
      if (remainingMs > 0) {
        return { allowed: false, retryAfterSeconds: Math.max(MIN_RETRY_AFTER_SECONDS, Math.ceil(remainingMs / MS_PER_SECOND)) };
      }
      this.states.set(key, { name: "half-open", trialInFlight: true });
      return { allowed: true, ticket: { key, trial: true } };
    }
    if (state.trialInFlight) {
      return { allowed: false, retryAfterSeconds: MIN_RETRY_AFTER_SECONDS };
    }
    state.trialInFlight = true;
    return { allowed: true, ticket: { key, trial: true } };
  }

  /** Records how an allowed call ended. */
  record(ticket: BreakerTicket, outcome: CallOutcome): void {
    const { key } = ticket;
    const state = this.states.get(key) ?? { name: "closed", failures: 0 };

    if (state.name === "half-open") {
      // Only the trial decides; calls that started before the breaker opened
      // and finish now carry no news about the location's current health.
      if (!ticket.trial) return;
      if (outcome === "success") this.states.delete(key);
      else if (outcome === "failure") this.open(key);
      // Neutral (429): no verdict, let the next caller be the trial.
      else state.trialInFlight = false;
      return;
    }
    if (state.name === "open") return; // late results of calls started while closed

    if (outcome === "success") {
      this.states.delete(key);
    } else if (outcome === "failure") {
      const failures = state.failures + 1;
      if (failures >= this.threshold) this.open(key);
      else this.states.set(key, { name: "closed", failures });
    }
  }

  private open(key: string): void {
    this.states.set(key, { name: "open", until: this.now() + this.cooldownMs });
  }
}
