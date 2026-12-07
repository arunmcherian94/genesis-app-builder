import { describe, expect, it } from "vitest";

import { DEFAULTS, type ModelPrice } from "../config.js";
import { costUsd, createBudget, createDeadlines, priceOf, worstCaseCostUsd, ZERO_USAGE } from "./budget.js";

const PRICES: Record<string, ModelPrice> = {
  big: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  small: { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
};
const LIMITS = { maxLlmCalls: 3, costCeilingUsd: 0.75, maxInputTokens: 50_000, prices: PRICES };

describe("cost", () => {
  it("cost math with cache tokens", () => {
    const usage = { inputTokens: 1000, outputTokens: 2000, cacheReadTokens: 4000, cacheWriteTokens: 3000 };
    // (1000*2 + 2000*10 + 4000*0.1 + 3000*2.5) / 1e6
    expect(costUsd(PRICES, "big", usage)).toBeCloseTo(0.0299, 10);
    expect(costUsd(PRICES, "small", usage)).toBeCloseTo((100 + 1000 + 40 + 375) / 1e6, 12);
    expect(costUsd(PRICES, "big", ZERO_USAGE)).toBe(0);
  });

  it("worst case prices input at the dearer of input and cache write, plus the full output cap", () => {
    expect(worstCaseCostUsd(PRICES, "big", 10_000, 16_000)).toBeCloseTo((10_000 * 2.5 + 16_000 * 10) / 1e6, 12);
  });

  it("an unknown model has no price", () => {
    expect(() => priceOf(PRICES, "nope")).toThrow(/nope/);
  });

  it("the default price table covers the default models and fits a full run under the ceiling", () => {
    const g = DEFAULTS.generation;
    const prices = Object.fromEntries(Object.entries(g.prices).map(([k, v]) => [k, { ...v }]));
    const worst =
      worstCaseCostUsd(prices, g.modelGenerate, g.maxInputTokens, g.maxOutputTokensGenerate) +
      g.maxRepairs * worstCaseCostUsd(prices, g.modelRepair, g.maxInputTokens, g.maxOutputTokensRepair);
    expect(worst).toBeLessThanOrEqual(g.costCeilingUsd);
  });
});

describe("budget tracker", () => {
  it("call cap", () => {
    const budget = createBudget(LIMITS);
    for (let i = 0; i < 3; i += 1) {
      expect(budget.canStart(i === 0 ? "generate" : "repair", "small", 1000, 8000)).toEqual({ ok: true });
      budget.addCall("small", ZERO_USAGE);
    }
    const check = budget.canStart("repair", "small", 1000, 8000);
    expect(check).toMatchObject({ ok: false, reason: "budget-exceeded" });
    expect(budget.calls).toBe(3);
  });

  it("ceiling: spent plus the next call's worst case must fit", () => {
    const budget = createBudget(LIMITS);
    // Spend $0.55: 55,000 output tokens on the big model.
    expect(budget.addCall("big", { ...ZERO_USAGE, outputTokens: 55_000 })).toBeCloseTo(0.55, 10);
    expect(budget.costUsd).toBeCloseTo(0.55, 10);
    // Worst case of a repair: 10,000 × 2.5 + 8,000 × 10 = $0.105 → $0.655 fits.
    expect(budget.canStart("repair", "big", 10_000, 8000)).toEqual({ ok: true });
    // 16,000 output: $0.185 → $0.735 fits; 20,000 output: $0.225 → $0.775 doesn't.
    expect(budget.canStart("repair", "big", 10_000, 16_000)).toEqual({ ok: true });
    const check = budget.canStart("repair", "big", 10_000, 20_000);
    expect(check.ok).toBe(false);
    if (!check.ok) expect(check.detail).toContain("$0.7500");
  });

  it("input over budget", () => {
    const budget = createBudget(LIMITS);
    expect(budget.canStart("generate", "small", 50_000, 1000)).toEqual({ ok: true });
    const check = budget.canStart("generate", "small", 50_001, 1000);
    expect(check).toMatchObject({ ok: false, reason: "budget-exceeded" });
    if (!check.ok) expect(check.detail).toContain("50001");
    expect(budget.calls).toBe(0);
  });

  it("snapshot holds the counters and the limits", () => {
    const budget = createBudget(LIMITS);
    budget.addCall("small", { inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 });
    expect(budget.snapshot()).toEqual({
      llmCalls: 1,
      costUsd: 0.1,
      limits: { maxLlmCalls: 3, costCeilingUsd: 0.75, maxInputTokens: 50_000 },
    });
  });
});

describe("deadlines", () => {
  it("each step gets min(its timeout, time left), never below zero", () => {
    let now = 1_000_000;
    const deadlines = createDeadlines(now, 360_000, () => now);
    expect(deadlines.runDeadline).toBe(1_360_000);
    expect(deadlines.stepTimeoutMs(240_000)).toBe(240_000);
    now += 300_000;
    expect(deadlines.timeLeftMs()).toBe(60_000);
    expect(deadlines.stepTimeoutMs(120_000)).toBe(60_000);
    expect(deadlines.expired()).toBe(false);
    now += 90_000;
    expect(deadlines.stepTimeoutMs(120_000)).toBe(0);
    expect(deadlines.expired()).toBe(true);
  });
});
