// The generation workflow (S6): a fixed, code-controlled sequence, never an
// agent loop. No HTTP here: routes.ts maps `prepareGeneration`'s refusals to
// problems and streams `runGeneration`'s events as server-sent events.
//
// prepareGeneration (before the stream, nothing billed):
//   gate (L1) → project (S4 404) → sub-account connected (S5 409)
//   → hourly token bucket → claim (lock, day quota, spend cap) in one transaction.
//   The bucket runs before the claim, so a bucket denial takes neither the
//   lock nor a day's quota.
//
// runGeneration (inside the stream; never throws, always releases the lock):
//   checking    run record, calendar names (metadata only), prompt, budget
//   planning    the generate call starts; its <plan> becomes the `plan` event
//   generating  files stream as file_start / token / file_end (round 0)
//   validating  the whole project after the changes, through the validator
//   repairing   round 1..GENERATION_MAX_REPAIRS: only the failing files go
//               back, each round one new call; repaired files stream with
//               their round
//   saving      the passing files and deletes, one transaction (repo.saveResult)
//
// Outcomes (spec AC5, AC7, AC8, small call g):
// - refused: <refuse> or the API's refusal; nothing applied.
// - completed: every change passed and nothing cut the run short.
// - partial: something was applied, but some files still failed after the
//   last repair, or the run was cut short (`reason`: budget-exceeded,
//   llm-unavailable) and the closed files that pass were kept.
// - failed: nothing applied (no files, none valid, the model unavailable
//   before any output, the budget gone before the first call, the save
//   refused); the stream ends with an `error` event.
//
// Validation failures about the whole project (path "(project)": too many
// files, project too large) can't be fixed file by file: the whole change set
// fails and nothing is applied. A stream that fails midway is never retried
// and no repair follows it (the run is partial at best anyway); its closed
// files that pass are kept. An answer cut off at the output cap with a file
// still open is treated the same way (reason budget-exceeded).
//
// Logs: one line per stage, one per model call and one at the end, each
// with requestId, generationId and projectId. Never prompt or code text,
// never per token.
import type { Config } from "../config.js";
import type { GatewayRepo } from "../gateway/repo.js";
import type { AccessProvider } from "../gateway/service.js";
import type { components } from "../generated/api.js";
import { callOperation } from "../highlevel/apiClient.js";
import type { CircuitBreaker } from "../highlevel/breaker.js";
import type { FetchFn } from "../highlevel/oauthClient.js";
import { getOperation } from "../highlevel/spec/index.js";
import type { Logger } from "../lib/logger.js";
import type { Problem, ProblemKind } from "../lib/problem.js";
import type { DeniedDecision, RateLimitConfig, RateLimiter } from "../lib/tokenBucket.js";
import { TokenError } from "../oauth/refresh.js";
import { apiReference } from "./apiReference.js";
import { createBudget, createDeadlines, ZERO_USAGE } from "./budget.js";
import { checkPrompt, type GateReason } from "./gate.js";
import { LlmError, type LlmClient, type LlmResult } from "./llm.js";
import { createParser, type ParserEvent, type ParseResult } from "./parser.js";
import { buildPrompt, promptVersion, renderSystemRules, type BuiltPrompt } from "./prompt.js";
import {
  SaveError,
  type ActiveStatus,
  type CallUsage,
  type ChangedFile,
  type FinishResult,
  type GenerationPlan,
  type GenerationRepo,
  type RunContext,
  type RunError,
  type RunUsage,
  type StageName,
} from "./repo.js";
import { PROJECT_PATH, validateFiles, type ValidationFailure, type ValidationResult } from "./validator.js";

type Schemas = components["schemas"];

/** Version of the stream protocol, sent in `meta` (CLAUDE.md versioning). */
export const STREAM_PROTOCOL = 1;

/**
 * The example prompt offered with a refusal when the model gave none: the
 * request Genesis is built and demoed around.
 */
export const FALLBACK_EXAMPLE_PROMPT = "Build a contact dashboard with search and a list of upcoming appointments";

/** The reason shown when the API itself declined (stop_reason refusal) or the model gave no reason. */
export const FALLBACK_REFUSAL_REASON = "Genesis can't build this request. It builds business apps on HighLevel data.";

/** Validation rules whose failure no rewrite of the file's content can fix (the path itself is wrong). */
const PATH_RULES: ReadonlySet<string> = new Set(["invalid-path", "server-owned-path", "case-duplicate"]);

/** Payload of each stream event, by event name (heartbeats come from the SSE writer). */
export interface GenerationEvents {
  meta: Schemas["GenerationMetaEvent"];
  stage: Schemas["GenerationStageEvent"];
  plan: Schemas["GenerationPlanEvent"];
  file_start: Schemas["GenerationFileStartEvent"];
  token: Schemas["GenerationTokenEvent"];
  file_end: Schemas["GenerationFileEndEvent"];
  done: Schemas["GenerationDoneEvent"];
  error: Schemas["GenerationErrorEvent"];
}

/** Sends one event to the client; a no-op once the client is gone (the run goes on regardless). */
export type Emit = <K extends keyof GenerationEvents>(event: K, data: GenerationEvents[K]) => void;

/** Builds a problem of one of our kinds for this request (lib/problem.ts, bound to the request by the route). */
export type ProblemFactory = (kind: ProblemKind, detail: string) => Problem;

export interface GenerationDeps {
  repo: GenerationRepo;
  /** users/{uid}/locations lookup: the gateway's repo. */
  locations: Pick<GatewayRepo, "getLocation">;
  /** The same limiter instance the other rate-limited routes use. */
  rateLimiter: RateLimiter;
  /** The model client, built on first use (it reads the Anthropic secret). */
  llm: () => LlmClient;
  /** HighLevel access for the calendar-names lookup: the gateway's token provider. */
  tokens: AccessProvider;
  /** HighLevel fetch; defaults to the global fetch. Tests pass recorded responses. */
  fetch?: FetchFn;
  /** Shared with the gateway (one per app instance); app.ts builds it when absent. */
  breaker?: CircuitBreaker;
  /** Clock, epoch ms; tests pin it. */
  now?: () => number;
  /** Wait between HighLevel retries; tests skip it. */
  sleep?: (ms: number) => Promise<void>;
}

export interface GenerationContext {
  deps: GenerationDeps;
  breaker: CircuitBreaker;
  config: Pick<Config, "generation" | "gateway" | "highLevel">;
  logger: Logger;
}

// ---------- before the stream ----------

/** The hourly bucket of one user (rateLimits/{key}; key alphabet per lib/tokenBucket.ts). */
export function generationUserKey(uid: string): string {
  return `gen_${uid}`;
}

const MINUTES_PER_HOUR = 60;

/** GENERATION_RATE_LIMIT_PER_HOUR as a token bucket: that many at once, refilled over the hour. */
export function hourlyLimit(perHour: number): RateLimitConfig {
  return { perMinute: perHour / MINUTES_PER_HOUR, burst: perHour };
}

export interface PrepareInput {
  uid: string;
  projectId: string;
  /** The prompt as sent; the gate cleans it. */
  prompt: string;
  requestId: string;
}

/** Everything a claimed run needs. The lock is held from here until runGeneration ends. */
export interface PreparedRun {
  uid: string;
  projectId: string;
  generationId: string;
  /** Cleaned by the gate. */
  prompt: string;
  requestId: string;
  context: RunContext;
}

export type PrepareOutcome =
  | { ok: true; run: PreparedRun }
  | { ok: false; kind: "prompt_rejected"; reason: GateReason; detail: string }
  | { ok: false; kind: "not_found" }
  /** `subAccount`: the sub-account's name if known, else its ID. */
  | { ok: false; kind: "not_connected" | "reconnect_required"; subAccount: string }
  | { ok: false; kind: "rate_limited"; decision: DeniedDecision }
  | { ok: false; kind: "daily_limit"; decision: DeniedDecision }
  | { ok: false; kind: "in_progress" }
  | { ok: false; kind: "spend_cap"; retryAfterSeconds: number };

/** The pre-stream checks, cheapest first; on success the run is claimed (lock + quota). */
export async function prepareGeneration(ctx: GenerationContext, input: PrepareInput): Promise<PrepareOutcome> {
  const { deps, logger } = ctx;
  const cfg = ctx.config.generation;
  const base = { requestId: input.requestId, step: "prepare", uid: input.uid, projectId: input.projectId };

  const gate = checkPrompt(input.prompt, { maxChars: cfg.promptMaxChars });
  if (!gate.ok) {
    // The reason and pattern name only: never the prompt.
    logger.warn("generation", { ...base, outcome: "prompt_rejected", reason: gate.reason, pattern: gate.pattern });
    return { ok: false, kind: "prompt_rejected", reason: gate.reason, detail: gate.detail };
  }

  const context = await deps.repo.loadContext(input.uid, input.projectId, cfg.historyMessages);
  if (context === null) {
    logger.warn("generation", { ...base, outcome: "not_found" });
    return { ok: false, kind: "not_found" };
  }
  const { locationId } = context.project;
  const location = await deps.locations.getLocation(input.uid, locationId);
  if (location === null || location.status !== "connected") {
    const kind = location?.status === "needs_reconnect" ? "reconnect_required" : "not_connected";
    logger.warn("generation", { ...base, locationId, outcome: kind });
    return { ok: false, kind, subAccount: location?.name ?? locationId };
  }

  // Refuse a second run before it spends an hourly token; claimRun below stays authoritative.
  if (await deps.repo.peekLock(input.uid)) {
    logger.warn("generation", { ...base, outcome: "generation-in-progress", early: true });
    return { ok: false, kind: "in_progress" };
  }

  const decision = await deps.rateLimiter.take(generationUserKey(input.uid), hourlyLimit(cfg.rateLimitPerHour));
  if (!decision.allowed) {
    logger.warn("generation", { ...base, outcome: "rate_limited", limit: "hourly" });
    return { ok: false, kind: "rate_limited", decision };
  }

  const generationId = deps.repo.newGenerationId(input.projectId);
  const claim = await deps.repo.claimRun({
    uid: input.uid,
    projectId: input.projectId,
    generationId,
    limits: { dailyLimit: cfg.dailyLimit, dailySpendCapUsd: cfg.dailySpendCapUsd, lockTtlSeconds: cfg.lockTtlSeconds },
  });
  if (!claim.ok) {
    logger.warn("generation", { ...base, generationId, outcome: claim.kind });
    if (claim.kind === "generation-in-progress") return { ok: false, kind: "in_progress" };
    if (claim.kind === "spend-cap-reached") return { ok: false, kind: "spend_cap", retryAfterSeconds: claim.retryAfterSeconds };
    // The day quota as a refused bucket, so the route sends the same 429 and headers as the hourly one.
    return {
      ok: false,
      kind: "daily_limit",
      decision: {
        allowed: false,
        limit: cfg.dailyLimit,
        remaining: 0,
        resetSeconds: claim.retryAfterSeconds,
        retryAfterSeconds: claim.retryAfterSeconds,
      },
    };
  }
  return { ok: true, run: { uid: input.uid, projectId: input.projectId, generationId, prompt: gate.prompt, requestId: input.requestId, context } };
}

// ---------- HighLevel metadata ----------

export type CalendarNames = { names: string[] } | { names: null; reason: string };

/**
 * The sub-account's calendar names (spec small call f): the only HighLevel
 * data the model sees, never contact data. Through the gateway's own token
 * provider, breaker, retries and deadline. Any failure is a reason, not an
 * error: the run goes on without metadata (flagged).
 */
export async function fetchCalendarNames(
  ctx: GenerationContext,
  uid: string,
  locationId: string,
  requestId: string,
): Promise<CalendarNames> {
  const op = getOperation("calendars", "list");
  if (op === undefined) return { names: null, reason: "no_operation" };
  const { gateway, highLevel } = ctx.config;
  try {
    const grant = await ctx.deps.tokens.getAccess(uid, locationId, requestId);
    if (!grant.scopes.includes(op.scope)) return { names: null, reason: "missing_scope" };
    const result = await callOperation({
      op,
      params: {},
      locationId,
      accessToken: grant.accessToken,
      deps: {
        apiBaseUrl: highLevel.apiBaseUrl,
        requestTimeoutMs: highLevel.requestTimeoutMs,
        deadlineMs: gateway.deadlineMs,
        retry: {
          maxAttempts: gateway.readRetryMaxAttempts,
          baseDelayMs: gateway.readRetryBaseDelayMs,
          maxDelayMs: gateway.readRetryMaxDelayMs,
        },
        breaker: ctx.breaker,
        fetch: ctx.deps.fetch,
        now: ctx.deps.now,
        sleep: ctx.deps.sleep,
      },
    });
    if (!result.ok) return { names: null, reason: result.error.kind };
    if (!("items" in result.data)) return { names: null, reason: "invalid_response" };
    const names: string[] = [];
    for (const item of result.data.items) {
      const name: unknown = typeof item === "object" && item !== null ? (item as Record<string, unknown>).name : undefined;
      if (typeof name === "string" && name.trim() !== "") names.push(name.trim());
    }
    return { names };
  } catch (err) {
    return { names: null, reason: err instanceof TokenError ? err.kind : "error" };
  }
}

// ---------- the run ----------

/** The rendered rules and API reference, built once per set of limits (they only depend on config). */
const promptParts = new Map<string, { rules: string; apiReference: string; promptVersion: string }>();

function partsFor(cfg: Config["generation"]) {
  const key = `${cfg.maxFiles}/${cfg.maxFileBytes}/${cfg.maxProjectBytes}`;
  let parts = promptParts.get(key);
  if (parts === undefined) {
    const rules = renderSystemRules(cfg);
    parts = { rules, apiReference: apiReference(), promptVersion: promptVersion(rules) };
    promptParts.set(key, parts);
  }
  return parts;
}

const STATUS_OF_STAGE: Record<StageName, ActiveStatus> = {
  checking: "generating",
  planning: "generating",
  generating: "generating",
  validating: "validating",
  repairing: "repairing",
  saving: "saving",
};

/** What cut the run short. */
interface StopReason {
  kind: Extract<ProblemKind, "budget-exceeded" | "llm-unavailable">;
  detail: string;
}

/** Path → new content, or null for a delete; paths as the model wrote them. */
type Changes = Map<string, string | null>;

type Outcome =
  | { status: "refused"; reason: string; example: string }
  | { status: "failed"; kind: ProblemKind; detail: string; failures: ValidationFailure[] }
  | {
      status: "completed" | "partial";
      stop: StopReason | null;
      summary: string;
      snapshotId: string;
      changedFiles: ChangedFile[];
      scopes: string[];
      failures: ValidationFailure[];
    };

interface ModelCall {
  parsed: ParseResult;
  result: LlmResult | null;
  error: LlmError | null;
}

function uniqueFailures(failures: readonly ValidationFailure[]): ValidationFailure[] {
  const seen = new Set<string>();
  return failures.filter((f) => {
    const key = `${f.path}\u0000${f.rule}\u0000${f.message}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * Runs a claimed generation to its end. Emits `meta` first and `done` or
 * `error` last; records the outcome on the run record; releases the lock.
 * Returns the final status. Never throws.
 */
export async function runGeneration(
  ctx: GenerationContext,
  run: PreparedRun,
  emit: Emit,
  problemOf: ProblemFactory,
): Promise<FinishResult["status"]> {
  const { deps, logger } = ctx;
  const { repo } = deps;
  const cfg = ctx.config.generation;
  const now = deps.now ?? Date.now;
  const startedAt = now();
  const deadlines = createDeadlines(startedAt, cfg.timeoutMs, now);
  const budget = createBudget(cfg);
  const parts = partsFor(cfg);
  const calls: CallUsage[] = [];
  const flags: string[] = [];
  const logBase = { requestId: run.requestId, generationId: run.generationId, projectId: run.projectId, uid: run.uid };

  // ----- progress (stage changes at once, the rest at most every progressFlushMs) -----
  const progress: {
    stage: StageName;
    round: number;
    stageStartedAt: number;
    plan: GenerationPlan | null;
    filesDone: string[];
    currentFile: string | null;
    firstTokenAtMs: number | undefined;
  } = { stage: "checking", round: 0, stageStartedAt: startedAt, plan: null, filesDone: [], currentFile: null, firstTokenAtMs: undefined };
  let writes: Promise<void> = Promise.resolve();
  let lastFlushAt = startedAt;
  let dirty = false;

  const usageSummary = (): RunUsage => ({
    calls: [...calls],
    // Every input token the API reported, cached ones included (per call, `calls` keeps the split).
    inputTokens: calls.reduce((sum, c) => sum + c.inputTokens + c.cacheReadTokens + c.cacheWriteTokens, 0),
    outputTokens: calls.reduce((sum, c) => sum + c.outputTokens, 0),
    costUsd: budget.costUsd,
  });

  const flush = (force: boolean): void => {
    if (!force && (!dirty || now() - lastFlushAt < cfg.progressFlushMs)) return;
    dirty = false;
    lastFlushAt = now();
    const patch = {
      status: STATUS_OF_STAGE[progress.stage],
      stage: progress.stage,
      plan: progress.plan,
      filesDone: [...progress.filesDone],
      currentFile: progress.currentFile,
      usage: usageSummary(),
      budget: budget.snapshot(),
      flags: [...new Set(flags)],
      ...(progress.firstTokenAtMs !== undefined ? { firstTokenAtMs: progress.firstTokenAtMs } : {}),
    };
    // Serialised, so a slow write can never land after a later one; a failed
    // progress write is logged and the run goes on (the final write is finishRun).
    writes = writes
      .then(() => repo.saveProgress(run.projectId, run.generationId, patch))
      .catch((err: unknown) => logger.warn("generation", { ...logBase, step: "progress", outcome: "write_failed", err }));
  };

  const logStage = (): void => {
    logger.info("generation", {
      ...logBase,
      step: "stage",
      stage: progress.stage,
      round: progress.round,
      durationMs: now() - progress.stageStartedAt,
      llmCalls: budget.calls,
      costUsd: budget.costUsd,
    });
  };

  const enterStage = (name: StageName, round: number): void => {
    logStage();
    progress.stage = name;
    progress.round = round;
    progress.stageStartedAt = now();
    emit("stage", { name, round });
    flush(true);
  };

  // ----- stream events from the parser -----
  const onParserEvent = (event: ParserEvent, round: number, allowedPaths?: ReadonlySet<string>): void => {
    // A repair may only rewrite the failing files; other paths are ignored (and flagged) later, so not streamed.
    if (allowedPaths !== undefined && "path" in event && !allowedPaths.has(event.path)) return;
    switch (event.type) {
      case "plan":
        if (round !== 0) return;
        progress.plan = event.plan;
        emit("plan", event.plan);
        if (progress.stage === "planning") enterStage("generating", 0);
        else dirty = true;
        return;
      case "file_start":
        if (progress.stage === "planning") enterStage("generating", 0);
        progress.currentFile = event.path;
        dirty = true;
        emit("file_start", { path: event.path, round });
        return;
      case "token":
        emit("token", { path: event.path, text: event.text });
        return;
      case "file_end":
        progress.currentFile = null;
        if (!progress.filesDone.includes(event.path)) progress.filesDone.push(event.path);
        dirty = true;
        emit("file_end", { path: event.path, bytes: event.bytes });
        return;
      default:
        // delete, summary, refuse: read from the parse result at the end.
        return;
    }
  };

  // ----- one model call -----
  const callModel = async (
    step: "generate" | "repair",
    round: number,
    built: BuiltPrompt,
    timeoutMs: number,
    allowedPaths?: ReadonlySet<string>,
  ): Promise<ModelCall> => {
    const model = step === "generate" ? cfg.modelGenerate : cfg.modelRepair;
    const maxTokens = step === "generate" ? cfg.maxOutputTokensGenerate : cfg.maxOutputTokensRepair;
    const parser = createParser();
    const onText = (text: string): void => {
      if (progress.firstTokenAtMs === undefined) {
        progress.firstTokenAtMs = now();
        dirty = true;
      }
      for (const event of parser.push(text)) onParserEvent(event, round, allowedPaths);
      flush(false);
    };
    let result: LlmResult | null = null;
    let error: LlmError | null = null;
    try {
      result = await deps
        .llm()
        .stream(
          { model, maxTokens, effort: cfg.effort, system: built.system, messages: built.messages },
          onText,
          { timeoutMs, idleTimeoutMs: cfg.idleTimeoutMs },
        );
    } catch (err) {
      if (!(err instanceof LlmError)) throw err;
      error = err;
    }
    const parsed = parser.end();
    for (const event of parsed.events) onParserEvent(event, round, allowedPaths);
    // A repair is asked for no plan; its "no-plan" is expected, not a flag.
    flags.push(...parsed.flags.filter((f) => step === "generate" || f !== "no-plan").map((f) => (step === "repair" ? `repair:${f}` : f)));

    // Every call counts, a failed one too (with whatever usage it reported).
    const usage = result?.usage ?? error?.usage ?? ZERO_USAGE;
    const costUsd = budget.addCall(model, usage);
    const call: CallUsage = {
      step,
      model,
      ...usage,
      costUsd,
      durationMs: result?.durationMs ?? error?.durationMs ?? 0,
      firstTokenMs: result?.firstTokenMs ?? error?.firstTokenMs ?? null,
      requestId: result?.requestId ?? error?.requestId ?? null,
      ...(error?.usageEstimated === true ? { estimated: true as const } : {}),
    };
    calls.push(call);
    logger[error === null ? "info" : "warn"]("generation", {
      ...logBase,
      step: "llm",
      llmStep: step,
      round,
      model,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cacheReadTokens: usage.cacheReadTokens,
      cacheWriteTokens: usage.cacheWriteTokens,
      usageEstimated: call.estimated === true,
      costUsd,
      durationMs: call.durationMs,
      firstTokenMs: call.firstTokenMs,
      llmRequestId: call.requestId,
      stopReason: result?.stopReason ?? null,
      outcome: error === null ? "ok" : error.kind,
      failureCause: error?.failureCause ?? null,
      llmStatus: error?.status ?? null,
      files: parsed.files.length,
    });
    try {
      await repo.addSpend(costUsd);
    } catch (err) {
      logger.error("generation", { ...logBase, step: "spend", outcome: "write_failed", err });
    }
    return { parsed, result, error };
  };

  // ----- validation -----
  const baseFiles = new Map(run.context.files.map((f) => [f.path, f.content]));
  const projectAfter = (changes: Changes): Map<string, string> => {
    const files = new Map(baseFiles);
    for (const [path, content] of changes) {
      if (content === null) files.delete(path);
      else files.set(path, content);
    }
    return files;
  };
  const validate = (changes: Changes): ValidationResult => {
    const result = validateFiles({ files: projectAfter(changes), changed: [...changes.keys()], limits: cfg });
    flags.push(...result.flags);
    return result;
  };

  /**
   * Drops failing changes until the rest passes (dropping a file can break
   * a file that imports it, hence the loop). Failures on paths outside the
   * change set come from deletes (an unchanged file importing a deleted
   * one) or a missing entry file: the deletes go first, then everything.
   */
  const settle = (changes: Changes): { kept: Changes; dropped: ValidationFailure[] } => {
    const kept: Changes = new Map(changes);
    const dropped: ValidationFailure[] = [];
    while (kept.size > 0) {
      const result = validate(kept);
      if (result.ok) break;
      if (result.failures.some((f) => f.path === PROJECT_PATH)) {
        dropped.push(...result.failures);
        kept.clear();
        break;
      }
      const failing = new Set(result.failures.map((f) => f.path));
      const removable = [...kept.keys()].filter((path) => failing.has(path));
      if (removable.length > 0) {
        for (const path of removable) kept.delete(path);
        dropped.push(...result.failures.filter((f) => removable.includes(f.path)));
        continue;
      }
      dropped.push(...result.failures);
      const deletes = [...kept].filter(([, content]) => content === null).map(([path]) => path);
      if (deletes.length > 0) for (const path of deletes) kept.delete(path);
      else kept.clear();
    }
    return { kept, dropped: uniqueFailures(dropped) };
  };

  const promptInput = (calendarNames: readonly string[] | null) => ({
    rules: parts.rules,
    apiReference: parts.apiReference,
    files: run.context.files,
    history: run.context.history,
    historyLimit: cfg.historyMessages,
    calendarNames,
    prompt: run.prompt,
  });

  const llmStop = (error: LlmError, what: string): StopReason =>
    error.failureCause === "timeout"
      ? { kind: "budget-exceeded", detail: `The ${what} ran out of time; the files finished before that were kept.` }
      : { kind: "llm-unavailable", detail: `The model stopped answering during the ${what}; the files finished before that were kept.` };

  const outOfTime = (): StopReason => ({ kind: "budget-exceeded", detail: "The generation used all of its time." });

  // ----- the workflow -----
  const workflow = async (): Promise<Outcome> => {
    await repo.createRun({
      uid: run.uid,
      projectId: run.projectId,
      generationId: run.generationId,
      prompt: run.prompt,
      promptVersion: parts.promptVersion,
      models: { generate: cfg.modelGenerate, repair: cfg.modelRepair },
      limits: budget.snapshot().limits,
    });
    emit("stage", { name: "checking", round: 0 });

    const calendars = await fetchCalendarNames(ctx, run.uid, run.context.project.locationId, run.requestId);
    if (calendars.names === null) {
      logger.warn("generation", { ...logBase, step: "metadata", outcome: "unavailable", reason: calendars.reason });
    }
    const generatePrompt = buildPrompt(promptInput(calendars.names));
    flags.push(...generatePrompt.flags);

    const check = budget.canStart("generate", cfg.modelGenerate, generatePrompt.estimatedInputTokens, cfg.maxOutputTokensGenerate);
    if (!check.ok) return { status: "failed", kind: "budget-exceeded", detail: check.detail, failures: [] };

    enterStage("planning", 0);
    const generated = await callModel("generate", 0, generatePrompt, deadlines.stepTimeoutMs(cfg.generateTimeoutMs));
    const { parsed } = generated;

    if (parsed.refusal !== null || generated.result?.refused === true) {
      return {
        status: "refused",
        reason: parsed.refusal?.reason || FALLBACK_REFUSAL_REASON,
        example: parsed.refusal?.example ?? FALLBACK_EXAMPLE_PROMPT,
      };
    }

    let stop: StopReason | null = null;
    if (generated.error !== null) {
      if (generated.error.kind !== "interrupted") {
        return {
          status: "failed",
          kind: "llm-unavailable",
          detail: "The model is unavailable right now; nothing was changed. Try again in a minute.",
          failures: [],
        };
      }
      stop = llmStop(generated.error, "generation");
    } else if (generated.result?.stopReason === "max_tokens" && parsed.unclosedFile !== null) {
      stop = {
        kind: "budget-exceeded",
        detail: `The answer reached its ${cfg.maxOutputTokensGenerate}-token limit while writing ${parsed.unclosedFile}; that file was dropped.`,
      };
    }

    const changes: Changes = new Map();
    for (const file of parsed.files) changes.set(file.path, file.content);
    for (const path of parsed.deletes) changes.set(path, null);
    if (changes.size === 0) {
      return {
        status: "failed",
        kind: stop?.kind ?? "validation-failed",
        detail: stop?.detail ?? "The model wrote no files; nothing was changed. Try describing the app in more detail.",
        failures: [],
      };
    }

    // Validate, then repair the failing files, round by round.
    let round = 0;
    enterStage("validating", round);
    let validation = validate(changes);
    while (!validation.ok && stop === null && round < cfg.maxRepairs) {
      if (validation.failures.some((f) => f.path === PROJECT_PATH)) break;
      const toFix = validation.failures.filter((f) => !PATH_RULES.has(f.rule));
      const paths = [...new Set(toFix.map((f) => f.path))];
      if (paths.length === 0) break;
      const current = projectAfter(changes);
      const repairPrompt = buildPrompt({
        ...promptInput(calendars.names),
        files: [...current].map(([path, content]) => ({ path, content })),
        repair: { failures: toFix, files: paths.map((path) => ({ path, content: current.get(path) ?? "" })) },
      });
      const canRepair = budget.canStart("repair", cfg.modelRepair, repairPrompt.estimatedInputTokens, cfg.maxOutputTokensRepair);
      if (!canRepair.ok) {
        stop = { kind: "budget-exceeded", detail: canRepair.detail };
        break;
      }
      const timeoutMs = deadlines.stepTimeoutMs(cfg.repairTimeoutMs);
      if (timeoutMs <= 0) {
        stop = outOfTime();
        break;
      }
      round += 1;
      enterStage("repairing", round);
      const allowed = new Set(paths);
      const repaired = await callModel("repair", round, repairPrompt, timeoutMs, allowed);
      for (const file of repaired.parsed.files) {
        if (allowed.has(file.path)) changes.set(file.path, file.content);
        else flags.push(`repair-extra-path:${file.path}`);
      }
      if (repaired.parsed.deletes.length > 0) flags.push("repair-delete-ignored");
      if (repaired.parsed.refusal !== null || repaired.result?.refused === true) flags.push("repair-refused");
      if (repaired.error !== null) stop = llmStop(repaired.error, "repair");
      enterStage("validating", round);
      validation = validate(changes);
    }

    const { kept, dropped } = settle(changes);
    if (kept.size === 0) {
      return {
        status: "failed",
        kind: stop?.kind ?? "validation-failed",
        detail: stop?.detail ?? "None of the generated files passed Genesis's checks; nothing was changed. Try again or rephrase the request.",
        failures: dropped,
      };
    }

    enterStage("saving", round);
    const files = [...kept].filter(([, c]) => c !== null).map(([path, content]) => ({ path, content: content ?? "" }));
    const deletes = [...kept].filter(([, c]) => c === null).map(([path]) => path);
    const summary = parsed.summary || `Updated ${files.length + deletes.length} file(s).`;
    try {
      const saved = await repo.saveResult({
        uid: run.uid,
        projectId: run.projectId,
        generationId: run.generationId,
        files,
        deletes,
        summary,
        requestTimeoutMs: cfg.previewRequestTimeoutMs,
      });
      return {
        status: dropped.length === 0 && stop === null ? "completed" : "partial",
        stop,
        summary,
        snapshotId: saved.snapshotId,
        changedFiles: saved.changedFiles,
        scopes: saved.scopes,
        failures: dropped,
      };
    } catch (err) {
      if (!(err instanceof SaveError)) throw err;
      logger.warn("generation", { ...logBase, step: "save", outcome: err.code });
      return err.code === "project-not-found"
        ? { status: "failed", kind: "not-found", detail: "The project was deleted during the generation; nothing was saved.", failures: dropped }
        : { status: "failed", kind: "internal", detail: `The generated files could not be saved (${err.code}).`, failures: dropped };
    }
  };

  // ----- finishing (always) -----
  const runError = (kind: ProblemKind, detail: string): { problem: Problem; error: RunError } => {
    const problem = problemOf(kind, detail);
    return { problem, error: { type: problem.type, title: problem.title, detail } };
  };

  const finish = async (outcome: Outcome): Promise<FinishResult["status"]> => {
    await writes;
    logStage();
    const durationMs = now() - startedAt;
    const usage = usageSummary();
    const common = {
      flags: [...new Set(flags)],
      usage,
      budget: budget.snapshot(),
      durationMs,
    };
    const doneUsage = { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, costUsd: usage.costUsd, durationMs };
    const base = { generationId: run.generationId };

    let result: FinishResult;
    let send: () => void;
    let reasonType: string | null = null;
    if (outcome.status === "refused") {
      result = {
        ...common,
        status: "refused",
        message: `${outcome.reason}\n\nTry instead: ${outcome.example}`,
        changedFiles: [],
        scopes: [],
        failures: [],
        snapshotId: null,
        error: null,
        summary: null,
      };
      send = () =>
        emit("done", {
          ...base,
          status: "refused",
          reason: null,
          summary: null,
          refusal: { reason: outcome.reason, examplePrompt: outcome.example },
          snapshotId: null,
          changedFiles: [],
          scopes: [],
          failures: [],
          usage: doneUsage,
        });
    } else if (outcome.status === "failed") {
      const { problem, error } = runError(outcome.kind, outcome.detail);
      reasonType = problem.type;
      result = {
        ...common,
        status: "failed",
        message: outcome.detail,
        changedFiles: [],
        scopes: [],
        failures: outcome.failures,
        snapshotId: null,
        error,
        summary: null,
      };
      send = () =>
        emit("error", {
          ...base,
          type: problem.type,
          title: problem.title,
          status: problem.status,
          detail: outcome.detail,
          // Always set by the problem factory; the schema needs it on the event.
          instance: problem.instance ?? "",
          requestId: run.requestId,
        });
    } else {
      const stopped = outcome.stop === null ? null : runError(outcome.stop.kind, outcome.stop.detail);
      reasonType = stopped?.problem.type ?? null;
      result = {
        ...common,
        status: outcome.status,
        changedFiles: outcome.changedFiles,
        scopes: outcome.scopes,
        failures: outcome.failures,
        snapshotId: outcome.snapshotId,
        error: stopped?.error ?? null,
        summary: outcome.summary,
      };
      send = () =>
        emit("done", {
          ...base,
          status: outcome.status,
          reason: reasonType,
          summary: outcome.summary,
          refusal: null,
          snapshotId: outcome.snapshotId,
          changedFiles: outcome.changedFiles,
          scopes: outcome.scopes,
          failures: outcome.failures,
          usage: doneUsage,
        });
    }

    try {
      await repo.finishRun(run.uid, run.projectId, run.generationId, result);
    } catch (err) {
      logger.error("generation", { ...logBase, step: "finish", outcome: "write_failed", err });
    }
    // After the record is final, so a client reacting to the last event reads the finished run.
    send();
    logger[result.status === "failed" ? "warn" : "info"]("generation", {
      ...logBase,
      step: "done",
      status: result.status,
      reason: reasonType,
      changedFiles: result.changedFiles.length,
      failures: result.failures.length,
      flags: result.flags,
      llmCalls: budget.calls,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      costUsd: usage.costUsd,
      durationMs,
      firstTokenMs: progress.firstTokenAtMs === undefined ? null : progress.firstTokenAtMs - startedAt,
      promptVersion: parts.promptVersion,
    });
    return result.status;
  };

  emit("meta", { generationId: run.generationId, projectId: run.projectId, protocol: STREAM_PROTOCOL });
  try {
    let outcome: Outcome;
    try {
      outcome = await workflow();
    } catch (err) {
      logger.error("generation", { ...logBase, step: progress.stage, outcome: "error", err });
      outcome = {
        status: "failed",
        kind: "internal",
        detail: "An unexpected error occurred; nothing was changed. Quote the requestId when reporting it.",
        failures: [],
      };
    }
    if (outcome.status !== "failed" && deadlines.expired()) {
      // Informational: the save still completed inside the function's own timeout.
      flags.push("run-deadline-passed");
    }
    return await finish(outcome);
  } catch (err) {
    // finish() itself guards its writes; this is the last resort.
    logger.error("generation", { ...logBase, step: "finish", outcome: "error", err });
    return "failed";
  } finally {
    try {
      await repo.releaseLock(run.uid, run.generationId);
    } catch (err) {
      // The lock expires on its own (GENERATION_LOCK_TTL_SECONDS).
      logger.error("generation", { ...logBase, step: "release_lock", outcome: "error", err });
    }
  }
}
