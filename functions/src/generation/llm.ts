// The one place that talks to the Anthropic API (S6 AC8). The workflow uses
// the `LlmClient` interface; tests drive the real SDK with a fake `fetch`
// that replays recorded server-sent events, so no test reaches the network.
//
// Per call:
// - `messages.stream` with the model, output cap, system blocks and messages.
// - Thinking off (plan open question 1): `between_tools` for Claude Sonnet
//   5.5, which rejects `disabled` (with no tools sent it means no thinking),
//   and `disabled` for Claude Haiku 5.5. Both are accepted only at effort
//   `high` or below, which is all GENERATION_EFFORT allows.
// - Effort through `output_config.effort`.
// - Start failures (429, 529, 5xx, connection) are retried by the SDK
//   (`maxRetries`, D15e); a stream that fails midway is never retried.
// - An overall timeout per call, and an idle watchdog that aborts when no
//   text arrives for `idleTimeoutMs` once the response has started.
// - `stop_reason: "refusal"` comes back as `refused: true`; there is no
//   server-side fallback model (plan open question 2).
//
// Nothing here logs: prompt and output text never leave this module except
// through the return value, and the API key stays inside the SDK client.
import Anthropic from "@anthropic-ai/sdk";
import type { MessageCreateParamsBase, ThinkingConfigParam } from "@anthropic-ai/sdk/resources/messages";

import type { Effort } from "../config.js";
import { ZERO_USAGE, type TokenUsage } from "./budget.js";
import type { PromptMessage, SystemBlock } from "./prompt.js";

export interface LlmRequest {
  model: string;
  maxTokens: number;
  effort: Effort;
  system: SystemBlock[];
  messages: PromptMessage[];
}

export interface LlmStreamOptions {
  /** Aborts the call from outside (not used by S6: a client disconnect doesn't stop the run). */
  signal?: AbortSignal;
  /** Whole call, start retries included. */
  timeoutMs: number;
  /** Longest gap between text chunks once the response has started. */
  idleTimeoutMs: number;
}

export interface LlmResult {
  /** All text the model wrote. */
  text: string;
  stopReason: string | null;
  usage: TokenUsage;
  requestId: string | null;
  model: string;
  /** From the call's start to the first text chunk; null when no text came. */
  firstTokenMs: number | null;
  durationMs: number;
  /** The API declined (`stop_reason: "refusal"`). */
  refused: boolean;
}

export interface LlmClient {
  stream(request: LlmRequest, onText: (text: string) => void, options: LlmStreamOptions): Promise<LlmResult>;
}

/**
 * - `unavailable`: no text arrived and the call failed (start failures after
 *   the SDK's retries, rejected requests, a dropped connection).
 * - `interrupted`: the stream failed after some text (`partialText` holds it).
 * - `timeout`: the overall timeout or the idle watchdog fired before any text.
 */
export type LlmErrorKind = "unavailable" | "interrupted" | "timeout";

/** What ended the call, for logs. */
export type LlmFailureCause = "idle" | "timeout" | "aborted" | "api" | "connection" | "callback";

export class LlmError extends Error {
  readonly kind: LlmErrorKind;
  readonly failureCause: LlmFailureCause;
  readonly partialText: string;
  /** Usage known when the call failed (zeros when none). */
  readonly usage: TokenUsage;
  /** True when `usage.outputTokens` was estimated from the partial text (the API reported fewer). */
  readonly usageEstimated: boolean;
  /** HTTP status of an API error, when there was one. */
  readonly status: number | null;
  readonly requestId: string | null;
  readonly firstTokenMs: number | null;
  readonly durationMs: number;

  constructor(init: {
    kind: LlmErrorKind;
    failureCause: LlmFailureCause;
    message: string;
    partialText: string;
    usage: TokenUsage;
    usageEstimated?: boolean;
    status: number | null;
    requestId: string | null;
    firstTokenMs: number | null;
    durationMs: number;
    cause?: unknown;
  }) {
    super(init.message, { cause: init.cause });
    this.name = "LlmError";
    this.kind = init.kind;
    this.failureCause = init.failureCause;
    this.partialText = init.partialText;
    this.usage = init.usage;
    this.usageEstimated = init.usageEstimated ?? false;
    this.status = init.status;
    this.requestId = init.requestId;
    this.firstTokenMs = init.firstTokenMs;
    this.durationMs = init.durationMs;
  }
}

/** Thinking setting that turns thinking off, per model (see the header). */
const THINKING_OFF: Readonly<Record<string, ThinkingConfigParam>> = {
  "claude-sonnet-5-5": { type: "between_tools" },
  "claude-haiku-5-5": { type: "disabled" },
};

export function thinkingOff(model: string): ThinkingConfigParam {
  // `disabled` is the off switch on every other model that has one; a model
  // without a price can't run anyway (config.ts checks the configured models).
  return THINKING_OFF[model] ?? { type: "disabled" };
}

/** The request body for `messages.stream`. */
export function requestBody(request: LlmRequest): MessageCreateParamsBase {
  return {
    model: request.model,
    max_tokens: request.maxTokens,
    system: request.system,
    messages: request.messages,
    thinking: thinkingOff(request.model),
    output_config: { effort: request.effort },
  };
}

interface UsageLike {
  input_tokens?: number | null;
  output_tokens?: number | null;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
}

export function toUsage(usage: UsageLike | null | undefined): TokenUsage {
  if (usage === null || usage === undefined) return { ...ZERO_USAGE };
  return {
    inputTokens: usage.input_tokens ?? 0,
    outputTokens: usage.output_tokens ?? 0,
    cacheReadTokens: usage.cache_read_input_tokens ?? 0,
    cacheWriteTokens: usage.cache_creation_input_tokens ?? 0,
  };
}

/** The part of the SDK client the LLM client uses (lets tests pass a stand-in). */
export type MessagesApi = Pick<Anthropic["messages"], "stream">;

/** Rough characters per output token, to cost a stream that failed before the API reported usage. */
export const CHARS_PER_TOKEN = 4;

/**
 * Usage of a failed call. A stream that dies mid-way often reports few or no
 * output tokens although text was generated (and billed), so take the larger
 * of the reported count and an estimate from the text received.
 */
function failedUsage(reported: TokenUsage, partialText: string): { usage: TokenUsage; estimated: boolean } {
  const estimate = Math.ceil(partialText.length / CHARS_PER_TOKEN);
  if (estimate <= reported.outputTokens) return { usage: reported, estimated: false };
  return { usage: { ...reported, outputTokens: estimate }, estimated: true };
}

/** An `LlmClient` over a `messages` API; `now` is injectable for tests. */
export function createLlmClient(api: MessagesApi, now: () => number = Date.now): LlmClient {
  return {
    async stream(request, onText, options) {
      const started = now();
      const controller = new AbortController();
      // Set from callbacks (timers, stream events), so held in an object.
      const state: { cause: LlmFailureCause | null; callbackError: unknown } = { cause: null, callbackError: null };
      const abort = (why: LlmFailureCause) => {
        state.cause ??= why;
        controller.abort();
      };
      const onCallerAbort = () => abort("aborted");
      if (options.signal?.aborted) abort("aborted");
      else options.signal?.addEventListener("abort", onCallerAbort, { once: true });

      const overall = setTimeout(() => abort("timeout"), options.timeoutMs);
      let idle: ReturnType<typeof setTimeout> | undefined;
      const armIdle = () => {
        clearTimeout(idle);
        idle = setTimeout(() => abort("idle"), options.idleTimeoutMs);
      };

      let text = "";
      let firstTokenMs: number | null = null;
      const stream = api.stream(requestBody(request), { signal: controller.signal, timeout: options.timeoutMs });
      stream.on("connect", armIdle);
      stream.on("text", (delta) => {
        if (controller.signal.aborted) return;
        firstTokenMs ??= now() - started;
        text += delta;
        armIdle();
        try {
          onText(delta);
        } catch (e) {
          state.callbackError = e;
          abort("callback");
        }
      });

      try {
        const message = await stream.finalMessage();
        return {
          text,
          stopReason: message.stop_reason ?? null,
          usage: toUsage(message.usage),
          requestId: stream.request_id ?? null,
          model: message.model,
          firstTokenMs,
          durationMs: now() - started,
          refused: message.stop_reason === "refusal",
        };
      } catch (e) {
        if (state.callbackError !== null) throw state.callbackError;
        const failureCause: LlmFailureCause =
          state.cause ?? (e instanceof Anthropic.APIConnectionError ? "connection" : "api");
        const status = e instanceof Anthropic.APIError && typeof e.status === "number" ? e.status : null;
        const kind: LlmErrorKind =
          text !== "" ? "interrupted" : failureCause === "idle" || failureCause === "timeout" ? "timeout" : "unavailable";
        const failed = failedUsage(toUsage(stream.currentMessage?.usage), text);
        throw new LlmError({
          kind,
          failureCause,
          // Only the SDK's error class and status: its message can quote the request.
          message: `LLM call ${kind} (${failureCause}${status !== null ? ` ${status}` : ""})`,
          partialText: text,
          usage: failed.usage,
          usageEstimated: failed.estimated,
          status,
          requestId: (e instanceof Anthropic.APIError ? e.requestID : null) ?? stream.request_id ?? null,
          firstTokenMs,
          durationMs: now() - started,
          cause: e,
        });
      } finally {
        clearTimeout(overall);
        clearTimeout(idle);
        options.signal?.removeEventListener("abort", onCallerAbort);
      }
    },
  };
}

export interface AnthropicClientOptions {
  /** SDK retries of a call's start (429, 529, 5xx, connection errors). */
  maxRetries: number;
  /** Replaces the global fetch (tests replay recorded streams with it). */
  fetch?: typeof fetch;
}

/** The production client: the Anthropic SDK with the given key. */
export function anthropicLlmClient(apiKey: string, options: AnthropicClientOptions): LlmClient {
  const client = new Anthropic({
    apiKey,
    maxRetries: options.maxRetries,
    // Explicit so an ANTHROPIC_LOG=debug in the environment can't make the
    // SDK log request bodies (prompts) or responses.
    logLevel: "warn",
    ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
  });
  return createLlmClient(client.messages);
}
