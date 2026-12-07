// Drives the real Anthropic SDK with a fake fetch that replays recorded
// server-sent events: no network, no API key.
import { describe, expect, it } from "vitest";

import { anthropicLlmClient, LlmError, requestBody, thinkingOff, type LlmRequest, type LlmStreamOptions } from "./llm.js";

// Built at runtime so the pre-commit secret scan never sees a key-shaped string.
const FAKE_KEY = ["test", "key", "not", "real"].join("-");

const REQUEST: LlmRequest = {
  model: "claude-haiku-5-5",
  maxTokens: 1000,
  effort: "high",
  system: [{ type: "text", text: "rules", cache_control: { type: "ephemeral" } }],
  messages: [{ role: "user", content: "Build a contact list" }],
};

const OPTIONS: LlmStreamOptions = { timeoutMs: 5000, idleTimeoutMs: 1000 };

function sse(type: string, data: object): string {
  return `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
}

const MESSAGE_START = sse("message_start", {
  message: {
    id: "msg_1",
    type: "message",
    role: "assistant",
    model: "claude-haiku-5-5",
    content: [],
    stop_reason: null,
    stop_sequence: null,
    usage: { input_tokens: 120, output_tokens: 1, cache_read_input_tokens: 2000, cache_creation_input_tokens: 300 },
  },
});

const BLOCK_START = sse("content_block_start", { index: 0, content_block: { type: "text", text: "" } });

function delta(text: string): string {
  return sse("content_block_delta", { index: 0, delta: { type: "text_delta", text } });
}

function end(stopReason: string, outputTokens: number): string[] {
  return [
    sse("content_block_stop", { index: 0 }),
    sse("message_delta", { delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: outputTokens } }),
    sse("message_stop", {}),
  ];
}

interface Step {
  /** Chunks of the response body; `"stall"` stops sending (the body stays open until aborted). */
  chunks?: (string | "stall")[];
  status?: number;
  /** Body for an error status. */
  error?: object;
  /** The fetch itself rejects (no connection). */
  networkError?: boolean;
}

/** A fake fetch that answers each call with the next step and records request bodies. */
function fakeFetch(steps: Step[]) {
  const bodies: Record<string, unknown>[] = [];
  let call = 0;
  const fetchFn = (async (_url: unknown, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    const step = steps[Math.min(call, steps.length - 1)] ?? {};
    call += 1;
    if (step.networkError) throw new TypeError("fetch failed");
    const headers = { "request-id": `req_${call}`, "retry-after-ms": "1" };
    if (step.status !== undefined && step.status !== 200) {
      return new Response(JSON.stringify({ type: "error", error: step.error ?? { type: "api_error", message: "boom" } }), {
        status: step.status,
        headers: { ...headers, "content-type": "application/json" },
      });
    }
    const signal = init?.signal;
    const encoder = new TextEncoder();
    // Sends one chunk per tick; stops once the reader cancels or the call is aborted.
    let stopped = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        signal?.addEventListener("abort", () => {
          if (stopped) return;
          stopped = true;
          controller.error(new DOMException("aborted", "AbortError"));
        });
        let i = 0;
        const next = () => {
          if (stopped) return;
          const chunk = step.chunks?.[i];
          i += 1;
          if (chunk === "stall") return;
          if (chunk === undefined) {
            stopped = true;
            controller.close();
            return;
          }
          controller.enqueue(encoder.encode(chunk));
          setTimeout(next, 1);
        };
        next();
      },
      cancel() {
        stopped = true;
      },
    });
    return new Response(body, { status: 200, headers: { ...headers, "content-type": "text/event-stream" } });
  }) as typeof fetch;
  return { fetchFn, bodies, calls: () => call };
}

function client(steps: Step[], maxRetries = 2) {
  const fake = fakeFetch(steps);
  return { llm: anthropicLlmClient(FAKE_KEY, { maxRetries, fetch: fake.fetchFn }), fake };
}

async function failure(promise: Promise<unknown>): Promise<LlmError> {
  try {
    await promise;
  } catch (e) {
    if (e instanceof LlmError) return e;
    throw e;
  }
  throw new Error("expected an LlmError");
}

describe("request body", () => {
  it("turns thinking off per model and sends effort, system and messages", () => {
    expect(thinkingOff("claude-sonnet-5-5")).toEqual({ type: "between_tools" });
    expect(thinkingOff("claude-haiku-5-5")).toEqual({ type: "disabled" });
    expect(requestBody({ ...REQUEST, model: "claude-sonnet-5-5" })).toEqual({
      model: "claude-sonnet-5-5",
      max_tokens: 1000,
      system: REQUEST.system,
      messages: REQUEST.messages,
      thinking: { type: "between_tools" },
      output_config: { effort: "high" },
    });
  });
});

describe("anthropic stream client", () => {
  it("forwards text as it arrives and maps usage, stop reason and request id", async () => {
    const { llm, fake } = client([
      { chunks: [MESSAGE_START, BLOCK_START, delta("<plan>"), delta("Steps:\n- list"), delta("</plan>"), ...end("end_turn", 42)] },
    ]);
    const seen: string[] = [];
    const result = await llm.stream(REQUEST, (t) => seen.push(t), OPTIONS);
    expect(seen).toEqual(["<plan>", "Steps:\n- list", "</plan>"]);
    expect(result).toMatchObject({
      text: "<plan>Steps:\n- list</plan>",
      stopReason: "end_turn",
      refused: false,
      model: "claude-haiku-5-5",
      requestId: "req_1",
      usage: { inputTokens: 120, outputTokens: 42, cacheReadTokens: 2000, cacheWriteTokens: 300 },
    });
    expect(result.firstTokenMs).toEqual(expect.any(Number));
    expect(fake.bodies[0]).toMatchObject({
      model: "claude-haiku-5-5",
      stream: true,
      thinking: { type: "disabled" },
      output_config: { effort: "high" },
      system: [{ type: "text", text: "rules", cache_control: { type: "ephemeral" } }],
    });
  });

  it("refusal stop reason → refused", async () => {
    const { llm } = client([{ chunks: [MESSAGE_START, BLOCK_START, delta("I can't"), ...end("refusal", 3)] }]);
    const result = await llm.stream(REQUEST, () => {}, OPTIONS);
    expect(result.refused).toBe(true);
    expect(result.stopReason).toBe("refusal");
  });

  it("start retried on 529, then streams", async () => {
    const { llm, fake } = client([
      { status: 529, error: { type: "overloaded_error", message: "Overloaded" } },
      { chunks: [MESSAGE_START, BLOCK_START, delta("ok"), ...end("end_turn", 1)] },
    ]);
    const result = await llm.stream(REQUEST, () => {}, OPTIONS);
    expect(result.text).toBe("ok");
    expect(fake.calls()).toBe(2);
  });

  it("start failures after the retries → unavailable", async () => {
    const { llm, fake } = client([{ status: 529, error: { type: "overloaded_error", message: "Overloaded" } }], 2);
    const error = await failure(llm.stream(REQUEST, () => {}, OPTIONS));
    expect(error).toMatchObject({ kind: "unavailable", failureCause: "api", status: 529, partialText: "" });
    expect(fake.calls()).toBe(3);
  });

  it("a rejected request is not retried → unavailable", async () => {
    const { llm, fake } = client([{ status: 400, error: { type: "invalid_request_error", message: "bad" } }]);
    const error = await failure(llm.stream(REQUEST, () => {}, OPTIONS));
    expect(error).toMatchObject({ kind: "unavailable", status: 400 });
    expect(error.message).not.toContain("bad");
    expect(fake.calls()).toBe(1);
  });

  it("no connection → unavailable", async () => {
    const { llm } = client([{ networkError: true }], 0);
    const error = await failure(llm.stream(REQUEST, () => {}, OPTIONS));
    expect(error).toMatchObject({ kind: "unavailable", failureCause: "connection", status: null });
  });

  it("idle stream aborts → interrupted with the partial text", async () => {
    const { llm, fake } = client([{ chunks: [MESSAGE_START, BLOCK_START, delta('<file path="src/App.vue">\n'), "stall"] }]);
    const error = await failure(llm.stream(REQUEST, () => {}, { timeoutMs: 5000, idleTimeoutMs: 50 }));
    expect(error).toMatchObject({ kind: "interrupted", failureCause: "idle", partialText: '<file path="src/App.vue">\n' });
    expect(error.usage.inputTokens).toBe(120);
    expect(fake.calls()).toBe(1); // a stream that fails midway is never retried
  });

  it("an interrupted stream with long partial text is costed from the text length", async () => {
    const long = "x".repeat(4001);
    const { llm } = client([{ chunks: [MESSAGE_START, BLOCK_START, delta(long), "stall"] }]);
    const error = await failure(llm.stream(REQUEST, () => {}, { timeoutMs: 5000, idleTimeoutMs: 50 }));
    expect(error.usage.outputTokens).toBe(1001);
    expect(error.usageEstimated).toBe(true);
  });

  it("a short partial keeps the reported output tokens", async () => {
    const { llm } = client([{ chunks: [MESSAGE_START, BLOCK_START, delta("ab"), "stall"] }]);
    const error = await failure(llm.stream(REQUEST, () => {}, { timeoutMs: 5000, idleTimeoutMs: 50 }));
    expect(error.usageEstimated).toBe(false);
  });

  it("idle before any text → timeout", async () => {
    const { llm } = client([{ chunks: [MESSAGE_START, "stall"] }]);
    const error = await failure(llm.stream(REQUEST, () => {}, { timeoutMs: 5000, idleTimeoutMs: 50 }));
    expect(error).toMatchObject({ kind: "timeout", failureCause: "idle", partialText: "" });
  });

  it("overall timeout while text keeps coming → interrupted", async () => {
    const chunks = [MESSAGE_START, BLOCK_START, ...Array.from({ length: 500 }, () => delta("x"))];
    const { llm } = client([{ chunks }]);
    const error = await failure(llm.stream(REQUEST, () => {}, { timeoutMs: 60, idleTimeoutMs: 1000 }));
    expect(error.kind).toBe("interrupted");
    expect(error.failureCause).toBe("timeout");
    expect(error.partialText.length).toBeGreaterThan(0);
  });

  it("an error event mid-stream → interrupted", async () => {
    const { llm } = client([
      { chunks: [MESSAGE_START, BLOCK_START, delta("part"), sse("error", { error: { type: "overloaded_error", message: "Overloaded" } })] },
    ]);
    const error = await failure(llm.stream(REQUEST, () => {}, OPTIONS));
    expect(error).toMatchObject({ kind: "interrupted", partialText: "part" });
  });

  it("a caller abort stops the call", async () => {
    const { llm } = client([{ chunks: [MESSAGE_START, BLOCK_START, delta("a"), "stall"] }]);
    const controller = new AbortController();
    const promise = llm.stream(REQUEST, () => controller.abort(), { ...OPTIONS, signal: controller.signal });
    const error = await failure(promise);
    expect(error).toMatchObject({ kind: "interrupted", failureCause: "aborted" });
  });

  it("an error thrown by onText is rethrown as is", async () => {
    const { llm } = client([{ chunks: [MESSAGE_START, BLOCK_START, delta("a"), delta("b"), ...end("end_turn", 2)] }]);
    const boom = new Error("handler failed");
    await expect(
      llm.stream(
        REQUEST,
        () => {
          throw boom;
        },
        OPTIONS,
      ),
    ).rejects.toBe(boom);
  });
});
