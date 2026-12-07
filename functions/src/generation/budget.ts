// Run budgets (S6 AC8, D24). Pure: no I/O, the clock is injected.
//
// - Cost: estimated from the configured price table (D21), never billed
//   amounts. Before each call, spent-so-far plus that call's worst case must
//   fit under the ceiling.
// - Calls: at most `maxLlmCalls` per run (the generate call included).
// - Input: a call whose estimated input exceeds `maxInputTokens` never starts.
// - Time: one deadline for the run; each step gets min(its own timeout, time left).
import type { GenerationConfig, ModelPrice } from "../config.js";

/** Token counts of one call, as the API reports them (input excludes cached tokens). */
export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export type BudgetStep = "generate" | "repair";

export type BudgetCheck = { ok: true } | { ok: false; reason: "budget-exceeded"; detail: string };

export type BudgetLimits = Pick<GenerationConfig, "maxLlmCalls" | "costCeilingUsd" | "maxInputTokens" | "prices">;

/** What the run record stores under `budget`. */
export interface BudgetSnapshot {
  llmCalls: number;
  costUsd: number;
  limits: { maxLlmCalls: number; costCeilingUsd: number; maxInputTokens: number };
}

export interface BudgetTracker {
  readonly calls: number;
  /** Estimated USD spent so far. */
  readonly costUsd: number;
  /** Whether a call may start; changes nothing. */
  canStart(step: BudgetStep, model: string, estimatedInputTokens: number, maxOutputTokens: number): BudgetCheck;
  /**
   * Records a finished or failed call: counts it and adds its cost. Pass zero
   * usage for a call that never got a response. Returns the call's cost.
   */
  addCall(model: string, usage: TokenUsage): number;
  snapshot(): BudgetSnapshot;
}

const PER_MILLION = 1_000_000;

export const ZERO_USAGE: TokenUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };

/** The model's price; a model without one is a config mistake (config.ts checks the configured ones at load). */
export function priceOf(prices: Readonly<Record<string, ModelPrice>>, model: string): ModelPrice {
  const price = prices[model];
  if (price === undefined) throw new Error(`no price for model "${model}"`);
  return price;
}

/** Estimated USD of one call from its reported usage, cache reads and writes included. */
export function costUsd(prices: Readonly<Record<string, ModelPrice>>, model: string, usage: TokenUsage): number {
  const p = priceOf(prices, model);
  return (
    (usage.inputTokens * p.input +
      usage.outputTokens * p.output +
      usage.cacheReadTokens * p.cacheRead +
      usage.cacheWriteTokens * p.cacheWrite) /
    PER_MILLION
  );
}

/**
 * The most a call can cost: every input token at the dearer of the input and
 * cache-write prices (a cache write costs more than plain input), and the
 * whole output cap. The input estimate (characters ÷ 4) is rough; pricing
 * every input token at the dearer rate leaves some margin for it.
 */
export function worstCaseCostUsd(
  prices: Readonly<Record<string, ModelPrice>>,
  model: string,
  estimatedInputTokens: number,
  maxOutputTokens: number,
): number {
  const p = priceOf(prices, model);
  return (estimatedInputTokens * Math.max(p.input, p.cacheWrite) + maxOutputTokens * p.output) / PER_MILLION;
}

function usd(amount: number): string {
  return `$${amount.toFixed(4)}`;
}

export function createBudget(limits: BudgetLimits): BudgetTracker {
  let calls = 0;
  let spent = 0;
  return {
    get calls() {
      return calls;
    },
    get costUsd() {
      return spent;
    },
    canStart(step, model, estimatedInputTokens, maxOutputTokens) {
      if (calls >= limits.maxLlmCalls) {
        return {
          ok: false,
          reason: "budget-exceeded",
          detail: `The run has used all ${limits.maxLlmCalls} model calls, so the ${step} step can't run.`,
        };
      }
      if (estimatedInputTokens > limits.maxInputTokens) {
        return {
          ok: false,
          reason: "budget-exceeded",
          detail: `The ${step} prompt is about ${estimatedInputTokens} tokens; the limit is ${limits.maxInputTokens}. Make the project smaller or the request shorter.`,
        };
      }
      const worst = worstCaseCostUsd(limits.prices, model, estimatedInputTokens, maxOutputTokens);
      if (spent + worst > limits.costCeilingUsd) {
        return {
          ok: false,
          reason: "budget-exceeded",
          detail: `The ${step} step could cost up to ${usd(worst)}; with ${usd(spent)} spent, the run would pass its ${usd(limits.costCeilingUsd)} limit.`,
        };
      }
      return { ok: true };
    },
    addCall(model, usage) {
      const cost = costUsd(limits.prices, model, usage);
      calls += 1;
      spent += cost;
      return cost;
    },
    snapshot() {
      return {
        llmCalls: calls,
        costUsd: spent,
        limits: {
          maxLlmCalls: limits.maxLlmCalls,
          costCeilingUsd: limits.costCeilingUsd,
          maxInputTokens: limits.maxInputTokens,
        },
      };
    },
  };
}

export interface Deadlines {
  /** Epoch ms when the whole run must end. */
  readonly runDeadline: number;
  timeLeftMs(): number;
  /** min(stepTimeoutMs, time left), never below 0. */
  stepTimeoutMs(stepTimeoutMs: number): number;
  expired(): boolean;
}

/** The run's deadline from its start; `now` is injectable for tests. */
export function createDeadlines(startedAt: number, runTimeoutMs: number, now: () => number = Date.now): Deadlines {
  const runDeadline = startedAt + runTimeoutMs;
  const timeLeftMs = () => Math.max(0, runDeadline - now());
  return {
    runDeadline,
    timeLeftMs,
    stepTimeoutMs: (stepTimeoutMs) => Math.max(0, Math.min(stepTimeoutMs, timeLeftMs())),
    expired: () => timeLeftMs() === 0,
  };
}
