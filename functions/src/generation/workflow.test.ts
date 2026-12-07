// The generation workflow (S6 AC5 refusal, AC6 events, AC7 repair, AC8
// budgets and LLM errors, AC10 record, usage, disconnect) with fakes: an
// in-memory repo, a scripted LLM client that replays recorded chunks, a
// recorded HighLevel calendars response and a pinned clock. No Firestore,
// no network, no Anthropic.
import type { Request, Response as ExpressResponse } from "express";
import { describe, expect, it, vi } from "vitest";

import { loadConfig } from "../config.js";
import { CircuitBreaker } from "../highlevel/breaker.js";
import type { FetchFn } from "../highlevel/oauthClient.js";
import type { LogFields, Logger } from "../lib/logger.js";
import { problem, PROBLEM_TYPE_BASE } from "../lib/problem.js";
import type { ProjectRecord } from "../projects/repo.js";
import { ZERO_USAGE, type TokenUsage } from "./budget.js";
import { LlmError, type LlmClient, type LlmErrorKind, type LlmFailureCause, type LlmRequest, type LlmStreamOptions } from "./llm.js";
import type { FinishResult, GenerationRepo, NewRun, ProgressPatch, RunContext, SaveInput } from "./repo.js";
import {
  FALLBACK_EXAMPLE_PROMPT,
  FALLBACK_REFUSAL_REASON,
  runGeneration,
  type GenerationContext,
  type GenerationEvents,
  type PreparedRun,
} from "./service.js";

const NOW = 1_800_000_000_000;

// ---------- recorded model output ----------

const PLAN = `<plan>
Steps:
- Search contacts as you type
Files:
- src/main.ts: entry
- src/App.vue: page
- src/components/ContactList.vue: list
APIs:
- contacts.search
Assumptions:
- none
</plan>`;

const MAIN = `import { createApp } from "vue";
import App from "./App.vue";
createApp(App).mount("#app");`;

const APP = `<script setup lang="ts">
import { onMounted, ref } from "vue";
import { contacts, HighLevelError, type HighLevelRecord } from "./lib/highlevel";
import ContactList from "./components/ContactList.vue";

const items = ref<HighLevelRecord[]>([]);
const error = ref("");
onMounted(async () => {
  try {
    items.value = (await contacts.search({})).items;
  } catch (e) {
    error.value = e instanceof HighLevelError ? e.detail : "Something went wrong.";
  }
});
</script>

<template>
  <main>
    <p v-if="error">{{ error }}</p>
    <ContactList :items="items" />
  </main>
</template>`;

const LIST = `<script setup lang="ts">
defineProps<{ items: Record<string, unknown>[] }>();
</script>
<template>
  <ul><li v-for="(item, i) in items" :key="i">{{ item.firstName }}</li></ul>
</template>`;

/** Fails validation (v-html), and nothing imports it. */
const UNUSED_BAD = `<script setup lang="ts">
const html = "<b>hi</b>";
</script>
<template><div v-html="html"></div></template>`;

const UNUSED_GOOD = `<script setup lang="ts">
const text = "hi";
</script>
<template><div>{{ text }}</div></template>`;

const APP_BAD = APP.replace("<p v-if=\"error\">{{ error }}</p>", '<p v-if="error" v-html="error"></p>');

function file(path: string, content: string): string {
  return `<file path="${path}">\n${content}\n</file>\n`;
}

const SUMMARY = "<summary>A contact list with search.</summary>";

const LOOM = `${PLAN}\n${file("src/main.ts", MAIN)}${file("src/App.vue", APP)}${file("src/components/ContactList.vue", LIST)}${SUMMARY}`;

/** Splits text into chunks of `size` characters, as a stream would deliver it. */
function chunks(text: string, size = 40): string[] {
  const out: string[] = [];
  for (let i = 0; i < text.length; i += size) out.push(text.slice(i, i + size));
  return out;
}

// ---------- fakes ----------

const USAGE: TokenUsage = { inputTokens: 1000, outputTokens: 2000, cacheReadTokens: 0, cacheWriteTokens: 6000 };

interface Script {
  text?: string;
  chunkSize?: number;
  /** Clock advance per chunk, in ms. */
  chunkMs?: number;
  stopReason?: string;
  refused?: boolean;
  usage?: TokenUsage;
  /** Throw an LlmError after the chunks. */
  error?: { kind?: LlmErrorKind; failureCause: LlmFailureCause; usageEstimated?: boolean };
}

function fakeLlm(scripts: Script[], clock: { now: number }) {
  const requests: LlmRequest[] = [];
  const options: LlmStreamOptions[] = [];
  const client: LlmClient = {
    async stream(request, onText, opts) {
      requests.push(request);
      options.push(opts);
      const script = scripts[requests.length - 1];
      if (script === undefined) throw new Error(`unexpected LLM call ${requests.length}`);
      let text = "";
      for (const chunk of chunks(script.text ?? "", script.chunkSize)) {
        clock.now += script.chunkMs ?? 10;
        text += chunk;
        onText(chunk);
      }
      if (script.error !== undefined) {
        throw new LlmError({
          kind: script.error.kind ?? (text === "" ? "unavailable" : "interrupted"),
          failureCause: script.error.failureCause,
          message: "scripted failure",
          partialText: text,
          usage: script.usage ?? ZERO_USAGE,
          usageEstimated: script.error.usageEstimated,
          status: null,
          requestId: `req_${requests.length}`,
          firstTokenMs: text === "" ? null : 10,
          durationMs: 500,
        });
      }
      return {
        text,
        stopReason: script.stopReason ?? "end_turn",
        usage: script.usage ?? USAGE,
        requestId: `req_${requests.length}`,
        model: request.model,
        firstTokenMs: 10,
        durationMs: 500,
        refused: script.refused ?? false,
      };
    },
  };
  return { client, requests, options };
}

function project(): ProjectRecord {
  return {
    id: "p1",
    name: "Contacts",
    description: "",
    locationId: "loc1",
    passVersion: 1,
    latestSnapshotId: null,
    manifestFunctions: null,
    hasUnsnapshottedEdits: false,
    schemaVersion: 1,
    createdAtMs: NOW,
    updatedAtMs: NOW,
  };
}

function fakeRepo(opts: { saveError?: Error; createRunError?: Error } = {}) {
  const order: string[] = [];
  const created: NewRun[] = [];
  const progress: ProgressPatch[] = [];
  const finished: FinishResult[] = [];
  const spend: number[] = [];
  const saved: SaveInput[] = [];
  const released: string[] = [];
  const repo: GenerationRepo = {
    claimRun: async () => ({ ok: true }),
    peekLock: async () => false,
    releaseLock: async (_uid, generationId) => {
      order.push("releaseLock");
      released.push(generationId);
      return true;
    },
    loadContext: async () => null,
    newGenerationId: () => "gen1",
    createRun: async (run) => {
      order.push("createRun");
      if (opts.createRunError) throw opts.createRunError;
      created.push(run);
    },
    saveProgress: async (_p, _g, patch) => {
      progress.push(patch);
    },
    finishRun: async (_uid, _p, _g, result) => {
      order.push("finishRun");
      finished.push(result);
    },
    addSpend: async (usd) => {
      spend.push(usd);
    },
    saveResult: async (input) => {
      order.push("saveResult");
      saved.push(input);
      if (opts.saveError) throw opts.saveError;
      return {
        snapshotId: "snap1",
        manualSnapshotId: null,
        changedFiles: [
          ...input.files.map((f) => ({ path: f.path, change: "added" as const })),
          ...input.deletes.map((path) => ({ path, change: "deleted" as const })),
        ],
        scopes: ["contacts.readonly"],
        manifestFunctions: ["contacts.search"],
        passVersion: 2,
      };
    },
  };
  return { repo, order, created, progress, finished, spend, saved, released };
}

function captureLogger() {
  const entries: { level: string; message: string; fields: LogFields }[] = [];
  const push = (level: string) => (message: string, fields: LogFields = {}) => {
    entries.push({ level, message, fields });
  };
  const logger: Logger = { info: push("info"), warn: push("warn"), error: push("error") };
  return { logger, entries };
}

const CALENDARS = { calendars: [{ id: "cal1", name: "Consultations" }, { id: "cal2", name: "Demos" }] };

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

type Emitted = { [K in keyof GenerationEvents]: { event: K; data: GenerationEvents[K] } }[keyof GenerationEvents];

interface SetupOptions {
  scripts: Script[];
  env?: Record<string, string>;
  calendarsStatus?: number;
  repo?: Parameters<typeof fakeRepo>[0];
  context?: Partial<RunContext>;
  /** Stop recording events after this many (a client that went away: emit becomes a no-op). */
  disconnectAfter?: number;
}

async function run(opts: SetupOptions) {
  const clock = { now: NOW };
  const config = loadConfig({ HL_API_BASE_URL: "https://hl.test", ...opts.env });
  const llm = fakeLlm(opts.scripts, clock);
  const repo = fakeRepo(opts.repo);
  const { logger, entries } = captureLogger();
  const fetch = vi.fn<FetchFn>(async () =>
    opts.calendarsStatus === undefined || opts.calendarsStatus === 200
      ? jsonResponse(200, CALENDARS)
      : jsonResponse(opts.calendarsStatus, { message: "boom" }),
  );
  const ctx: GenerationContext = {
    deps: {
      repo: repo.repo,
      locations: { getLocation: async () => ({ status: "connected", name: "Shop" }) },
      rateLimiter: { take: async () => ({ allowed: true, limit: 6, remaining: 5, resetSeconds: 600 }) },
      llm: () => llm.client,
      tokens: { getAccess: async () => ({ accessToken: "hl-token-not-real", scopes: ["calendars.readonly", "contacts.readonly"] }) },
      fetch,
      now: () => clock.now,
      sleep: async () => {},
    },
    breaker: new CircuitBreaker({ failureThreshold: 5, cooldownSeconds: 30, now: () => clock.now }),
    config,
    logger,
  };
  const prepared: PreparedRun = {
    uid: "user-1",
    projectId: "p1",
    generationId: "gen1",
    prompt: "Build a contact dashboard with search",
    requestId: "req-1",
    context: { project: project(), files: [], history: [], ...opts.context },
  };
  const events: Emitted[] = [];
  let sent = 0;
  const emit = <K extends keyof GenerationEvents>(event: K, data: GenerationEvents[K]) => {
    sent += 1;
    if (opts.disconnectAfter !== undefined && sent > opts.disconnectAfter) return;
    events.push({ event, data } as Emitted);
  };
  const req = { originalUrl: "/v1/projects/p1/generations" } as Request;
  const res = { locals: { requestId: "req-1" } } as unknown as ExpressResponse;
  const status = await runGeneration(ctx, prepared, emit, (kind, detail) => problem(req, res, kind, { detail }));
  const last = events[events.length - 1];
  return { status, events, last, llm, repo, entries, fetch, clock, config };
}

const names = (events: Emitted[]) => events.filter((e) => e.event !== "token").map((e) => (e.event === "stage" ? `stage:${e.data.name}:${e.data.round}` : e.event));

function doneOf(last: Emitted | undefined) {
  if (last?.event !== "done") throw new Error(`last event is ${last?.event}, not done`);
  return last.data;
}

function errorOf(last: Emitted | undefined) {
  if (last?.event !== "error") throw new Error(`last event is ${last?.event}, not error`);
  return last.data;
}

const type = (kind: string) => `${PROBLEM_TYPE_BASE}${kind}`;

// ---------- tests ----------

describe("runGeneration: happy path (AC6, AC10)", () => {
  it("Loom fixture streams meta → stage → plan → file events → done in order, and saves", async () => {
    const r = await run({ scripts: [{ text: LOOM }] });
    expect(r.status).toBe("completed");
    expect(names(r.events)).toEqual([
      "meta",
      "stage:checking:0",
      "stage:planning:0",
      "plan",
      "stage:generating:0",
      "file_start",
      "file_end",
      "file_start",
      "file_end",
      "file_start",
      "file_end",
      "stage:validating:0",
      "stage:saving:0",
      "done",
    ]);
    expect(r.events[0]).toEqual({ event: "meta", data: { generationId: "gen1", projectId: "p1", protocol: 1 } });
    const fileStarts = r.events.filter((e) => e.event === "file_start").map((e) => e.data);
    expect(fileStarts).toEqual([
      { path: "src/main.ts", round: 0 },
      { path: "src/App.vue", round: 0 },
      { path: "src/components/ContactList.vue", round: 0 },
    ]);
    const appText = r.events
      .filter((e) => e.event === "token" && e.data.path === "src/App.vue")
      .map((e) => (e.event === "token" ? e.data.text : ""))
      .join("");
    expect(appText).toBe(APP);

    expect(r.repo.saved).toHaveLength(1);
    expect(r.repo.saved[0]?.files.map((f) => f.path)).toEqual(["src/main.ts", "src/App.vue", "src/components/ContactList.vue"]);
    expect(r.repo.saved[0]?.summary).toBe("A contact list with search.");
    expect(r.repo.saved[0]?.requestTimeoutMs).toBe(35_000);

    const done = doneOf(r.last);
    expect(done).toMatchObject({
      generationId: "gen1",
      status: "completed",
      reason: null,
      refusal: null,
      snapshotId: "snap1",
      scopes: ["contacts.readonly"],
      failures: [],
    });
    expect(done.usage).toEqual({ inputTokens: 7000, outputTokens: 2000, costUsd: expect.any(Number), durationMs: expect.any(Number) });
    expect(done).not.toHaveProperty("flags");

    expect(r.repo.order).toEqual(["createRun", "saveResult", "finishRun", "releaseLock"]);
    expect(r.repo.finished[0]).toMatchObject({ status: "completed", snapshotId: "snap1", error: null, summary: "A contact list with search." });
    expect(r.repo.created[0]).toMatchObject({ promptVersion: expect.stringMatching(/^[0-9a-f]{8}$/), models: { generate: "claude-sonnet-5-5" } });
  });

  it("sends calendar names (metadata only) and the generate caps to the model", async () => {
    const r = await run({ scripts: [{ text: LOOM }] });
    const request = r.llm.requests[0];
    expect(request?.maxTokens).toBe(16_000);
    expect(request?.messages[0]?.content).toContain("Consultations");
    expect(r.llm.options[0]).toEqual({ timeoutMs: 240_000, idleTimeoutMs: 30_000 });
    expect(r.fetch).toHaveBeenCalledTimes(1);
  });

  it("logs one line per stage, one per model call and one at the end; never prompt or code", async () => {
    const r = await run({ scripts: [{ text: LOOM, chunkSize: 5 }] });
    const steps = r.entries.map((e) => e.fields.step);
    expect(steps.filter((s) => s === "llm")).toHaveLength(1);
    expect(steps.filter((s) => s === "done")).toHaveLength(1);
    expect(steps.filter((s) => s === "stage").length).toBeLessThan(10);
    for (const e of r.entries) expect(e.fields.requestId).toBe("req-1");
    const text = JSON.stringify(r.entries);
    expect(text).not.toContain("contact dashboard");
    expect(text).not.toContain("createApp");
  });
});

describe("runGeneration: repair (AC7)", () => {
  it("injected failure is repaired → completed", async () => {
    const r = await run({
      scripts: [
        { text: LOOM.replace(APP, APP_BAD) },
        { text: file("src/App.vue", APP) },
      ],
    });
    expect(r.status).toBe("completed");
    expect(r.llm.requests).toHaveLength(2);
    expect(r.llm.requests[1]?.maxTokens).toBe(8000);
    const repairMessage = r.llm.requests[1]?.messages[0]?.content ?? "";
    expect(repairMessage).toContain("files_to_fix");
    expect(repairMessage).toContain('path="src/App.vue"');
    expect(repairMessage).not.toContain('<project_file path="src/main.ts">');
    expect(names(r.events)).toContain("stage:repairing:1");
    expect(names(r.events)).toContain("stage:validating:1");
    expect(r.events.filter((e) => e.event === "file_start").map((e) => e.data)).toContainEqual({ path: "src/App.vue", round: 1 });
    expect(r.repo.saved[0]?.files.find((f) => f.path === "src/App.vue")?.content).toBe(APP);
    expect(doneOf(r.last)).toMatchObject({ status: "completed", failures: [] });
  });

  it("still failing after the last repair → partial, valid files kept", async () => {
    const r = await run({
      scripts: [
        { text: `${LOOM}${file("src/components/Unused.vue", UNUSED_BAD)}` },
        { text: file("src/components/Unused.vue", UNUSED_BAD) },
        { text: file("src/components/Unused.vue", UNUSED_BAD) },
      ],
    });
    expect(r.status).toBe("partial");
    expect(r.llm.requests).toHaveLength(3); // generate + GENERATION_MAX_REPAIRS (2)
    expect(r.repo.saved[0]?.files.map((f) => f.path)).toEqual(["src/main.ts", "src/App.vue", "src/components/ContactList.vue"]);
    const done = doneOf(r.last);
    expect(done.status).toBe("partial");
    expect(done.reason).toBeNull();
    expect(done.failures.map((f) => f.path)).toEqual(["src/components/Unused.vue"]);
    expect(r.repo.finished[0]?.failures).toEqual(done.failures);
  });

  it("a repair may only rewrite the failing files; other paths are ignored and flagged", async () => {
    const r = await run({
      scripts: [
        { text: `${LOOM}${file("src/components/Unused.vue", UNUSED_BAD)}` },
        { text: `${file("src/components/Unused.vue", UNUSED_GOOD)}${file("src/main.ts", "broken(")}` },
      ],
    });
    expect(r.status).toBe("completed");
    expect(r.repo.saved[0]?.files.find((f) => f.path === "src/main.ts")?.content).toBe(MAIN);
    expect(r.repo.finished[0]?.flags).toContain("repair-extra-path:src/main.ts");
    // Not streamed either: only the failing file shows up in the repair round.
    const repairStarts = r.events.flatMap((e) => (e.event === "file_start" && e.data.round > 0 ? [e.data.path] : []));
    expect(repairStarts).toEqual(["src/components/Unused.vue"]);
    expect(r.events.some((e) => e.event === "token" && e.data.path === "src/main.ts" && e.data.text.includes("broken"))).toBe(false);
  });

  it("a file failing for its path is never sent to repair and is not applied", async () => {
    const r = await run({ scripts: [{ text: `${LOOM}${file("src/lib/highlevel.ts", "export {};")}` }] });
    expect(r.llm.requests).toHaveLength(1);
    expect(r.status).toBe("partial");
    expect(doneOf(r.last).failures).toEqual([expect.objectContaining({ path: "src/lib/highlevel.ts", rule: "server-owned-path" })]);
    expect(r.repo.saved[0]?.files.map((f) => f.path)).not.toContain("src/lib/highlevel.ts");
  });

  it("a case-duplicate path is dropped, never sent to repair", async () => {
    const existing = { path: "src/helpers.ts", content: "export const a = 1;\n", updatedBy: "user" as const };
    const r = await run({
      scripts: [{ text: `${LOOM}${file("src/Helpers.ts", "export const b = 2;\n")}` }],
      context: { files: [existing] },
    });
    expect(r.llm.requests).toHaveLength(1);
    expect(r.status).toBe("partial");
    expect(doneOf(r.last).failures).toEqual([expect.objectContaining({ path: "src/Helpers.ts", rule: "case-duplicate" })]);
    expect(r.repo.saved[0]?.files.map((f) => f.path)).not.toContain("src/Helpers.ts");
  });

  it("a project-wide failure (too many files) fails the whole change set: failed, nothing applied", async () => {
    const r = await run({ scripts: [{ text: LOOM }], env: { GENERATION_MAX_FILES: "2" } });
    expect(r.status).toBe("failed");
    expect(r.llm.requests).toHaveLength(1);
    expect(r.repo.saved).toHaveLength(0);
    expect(errorOf(r.last)).toMatchObject({ type: type("validation-failed"), status: 422, generationId: "gen1", requestId: "req-1" });
    expect(r.repo.finished[0]?.failures).toEqual([expect.objectContaining({ path: "(project)", rule: "too-many-files" })]);
  });

  it("dropping a failing file that others import drops them too; nothing valid left → failed", async () => {
    const r = await run({ scripts: [{ text: LOOM.replace(LIST, `${LIST}<div v-html="x"></div>`) }], env: { GENERATION_MAX_REPAIRS: "0" } });
    expect(r.status).toBe("failed");
    expect(r.repo.saved).toHaveLength(0);
    expect(errorOf(r.last).type).toBe(type("validation-failed"));
  });
});

describe("runGeneration: refusal (AC5)", () => {
  it("<refuse> → refused, nothing saved, the model's example prompt", async () => {
    const r = await run({ scripts: [{ text: '<refuse reason="Essays are not apps." example="Build a contact list with search"/>' }] });
    expect(r.status).toBe("refused");
    expect(r.repo.saved).toHaveLength(0);
    expect(doneOf(r.last)).toMatchObject({
      status: "refused",
      refusal: { reason: "Essays are not apps.", examplePrompt: "Build a contact list with search" },
      snapshotId: null,
      changedFiles: [],
    });
    const finished = r.repo.finished[0];
    expect(finished?.status).toBe("refused");
    expect(finished && "message" in finished ? finished.message : "").toContain("Build a contact list with search");
    expect(r.repo.spend).toHaveLength(1); // the refusal was a paid call (small call b)
  });

  it("no example from the model → the fixed example prompt", async () => {
    const r = await run({ scripts: [{ text: '<refuse reason="React is not available in Genesis."/>' }] });
    expect(doneOf(r.last).refusal).toEqual({ reason: "React is not available in Genesis.", examplePrompt: FALLBACK_EXAMPLE_PROMPT });
  });

  it("the API's refusal stop reason → refused with the fixed reason and example", async () => {
    const r = await run({ scripts: [{ text: "", refused: true, stopReason: "refusal" }] });
    expect(r.status).toBe("refused");
    expect(doneOf(r.last).refusal).toEqual({ reason: FALLBACK_REFUSAL_REASON, examplePrompt: FALLBACK_EXAMPLE_PROMPT });
  });
});

describe("runGeneration: LLM errors and budgets (AC8)", () => {
  it("start failure with no output → failed llm-unavailable (503), nothing saved", async () => {
    const r = await run({ scripts: [{ error: { failureCause: "api" } }] });
    expect(r.status).toBe("failed");
    expect(errorOf(r.last)).toMatchObject({ type: type("llm-unavailable"), status: 503, title: "Model unavailable" });
    expect(r.repo.saved).toHaveLength(0);
    expect(r.repo.finished[0]).toMatchObject({ status: "failed", error: { type: type("llm-unavailable") } });
    expect(r.repo.finished[0]?.usage.calls).toHaveLength(1);
  });

  it.each([
    ["interrupted stream keeps closed files", "connection" as const, "llm-unavailable"],
    ["idle stream aborts → partial", "idle" as const, "llm-unavailable"],
    ["call timeout mid-stream → partial, budget-exceeded", "timeout" as const, "budget-exceeded"],
  ])("%s", async (_name, failureCause, reason) => {
    const cut = `${PLAN}\n${file("src/main.ts", MAIN)}${file("src/App.vue", APP)}${file("src/components/ContactList.vue", LIST)}<file path="src/components/Half.vue">\n<template>`;
    const r = await run({ scripts: [{ text: cut, error: { failureCause } }] });
    expect(r.status).toBe("partial");
    expect(r.llm.requests).toHaveLength(1); // never retried, no repair after it
    expect(r.repo.saved[0]?.files.map((f) => f.path)).toEqual(["src/main.ts", "src/App.vue", "src/components/ContactList.vue"]);
    expect(doneOf(r.last).reason).toBe(type(reason));
    expect(r.repo.finished[0]?.error?.type).toBe(type(reason));
    expect(r.repo.finished[0]?.flags).toContain("unclosed-file:src/components/Half.vue");
  });

  it("an estimated failed call is costed and marked estimated in the record", async () => {
    const usage = { ...ZERO_USAGE, inputTokens: 1000, outputTokens: 4000 };
    const r = await run({ scripts: [{ text: `${PLAN}<file path="src/main.ts">\nimport`, usage, error: { failureCause: "idle", usageEstimated: true } }] });
    const call = r.repo.finished[0]?.usage.calls[0];
    expect(call).toMatchObject({ outputTokens: 4000, estimated: true });
    expect(call?.costUsd).toBeGreaterThan(0);
  });

  it("interrupted before any file closed → failed", async () => {
    const r = await run({ scripts: [{ text: `${PLAN}<file path="src/main.ts">\nimport`, error: { failureCause: "idle" } }] });
    expect(r.status).toBe("failed");
    expect(errorOf(r.last).type).toBe(type("llm-unavailable"));
  });

  it("answer cut at the output cap with a file open → partial, budget-exceeded", async () => {
    const r = await run({ scripts: [{ text: `${LOOM}<file path="src/components/More.vue">\n<template>`, stopReason: "max_tokens" }] });
    expect(r.status).toBe("partial");
    expect(doneOf(r.last).reason).toBe(type("budget-exceeded"));
    expect(r.llm.requests).toHaveLength(1);
  });

  it("budget overrun → budget-exceeded, partial kept", async () => {
    // Generate spends $0.70 (70k output tokens at $10/M): a repair's worst case no longer fits under $0.75.
    const r = await run({
      scripts: [{ text: `${LOOM}${file("src/components/Unused.vue", UNUSED_BAD)}`, usage: { ...ZERO_USAGE, outputTokens: 70_000 } }],
    });
    expect(r.llm.requests).toHaveLength(1);
    expect(r.status).toBe("partial");
    const done = doneOf(r.last);
    expect(done.reason).toBe(type("budget-exceeded"));
    expect(done.failures.map((f) => f.path)).toEqual(["src/components/Unused.vue"]);
    expect(r.repo.saved[0]?.files).toHaveLength(3);
  });

  it("call cap reached before a repair → partial, budget-exceeded", async () => {
    const r = await run({
      scripts: [{ text: `${LOOM}${file("src/components/Unused.vue", UNUSED_BAD)}` }],
      env: { GENERATION_MAX_LLM_CALLS: "1" },
    });
    expect(r.llm.requests).toHaveLength(1);
    expect(r.status).toBe("partial");
    expect(doneOf(r.last).reason).toBe(type("budget-exceeded"));
    expect(r.repo.finished[0]?.budget).toMatchObject({ llmCalls: 1, limits: { maxLlmCalls: 1 } });
  });

  it("input over budget before the first call → failed budget-exceeded, no call", async () => {
    const r = await run({ scripts: [], env: { GENERATION_MAX_INPUT_TOKENS: "100" } });
    expect(r.llm.requests).toHaveLength(0);
    expect(r.status).toBe("failed");
    expect(errorOf(r.last)).toMatchObject({ type: type("budget-exceeded"), status: 422 });
  });

  it("per-call timeout is the step timeout capped by the time left in the run", async () => {
    const r = await run({
      // The generate call takes 200 s of the 250 s run: the repair gets 50 s, not 120 s.
      scripts: [{ text: `${LOOM}${file("src/components/Unused.vue", UNUSED_BAD)}`, chunkSize: 100_000, chunkMs: 200_000 }, { text: file("src/components/Unused.vue", UNUSED_GOOD) }],
      env: { GENERATION_TIMEOUT_MS: "250000" },
    });
    expect(r.llm.options.map((o) => o.timeoutMs)).toEqual([240_000, 50_000]);
    expect(r.status).toBe("completed");
  });

  it("model wrote no files → failed", async () => {
    const r = await run({ scripts: [{ text: `${PLAN}${SUMMARY}` }] });
    expect(r.status).toBe("failed");
    expect(errorOf(r.last).type).toBe(type("validation-failed"));
  });
});

describe("runGeneration: record, usage, metadata, lock (AC10)", () => {
  it("usage sums API usage across calls, and spend is added after each call", async () => {
    const r = await run({
      scripts: [
        { text: LOOM.replace(APP, APP_BAD), usage: { inputTokens: 1000, outputTokens: 3000, cacheReadTokens: 0, cacheWriteTokens: 6000 } },
        { text: file("src/App.vue", APP), usage: { inputTokens: 500, outputTokens: 1000, cacheReadTokens: 6000, cacheWriteTokens: 0 } },
      ],
    });
    const usage = r.repo.finished[0]?.usage;
    expect(usage?.calls.map((c) => [c.step, c.model, c.requestId])).toEqual([
      ["generate", "claude-sonnet-5-5", "req_1"],
      ["repair", "claude-sonnet-5-5", "req_2"],
    ]);
    expect(usage?.inputTokens).toBe(1000 + 6000 + 500 + 6000);
    expect(usage?.outputTokens).toBe(4000);
    // Sonnet: $2 in, $10 out, $0.10 cache read, $2.50 cache write per million.
    const generate = (1000 * 2 + 3000 * 10 + 6000 * 2.5) / 1e6;
    const repair = (500 * 2 + 1000 * 10 + 6000 * 0.1) / 1e6;
    expect(r.repo.spend).toEqual([generate, repair]);
    expect(usage?.costUsd).toBeCloseTo(generate + repair, 10);
    expect(doneOf(r.last).usage).toMatchObject({ inputTokens: 13_500, outputTokens: 4000 });
  });

  it("client disconnect mid-stream → run completes and saves", async () => {
    const r = await run({ scripts: [{ text: LOOM, chunkSize: 5 }], disconnectAfter: 6 });
    expect(r.events).toHaveLength(6);
    expect(r.status).toBe("completed");
    expect(r.repo.saved).toHaveLength(1);
    expect(r.repo.finished[0]?.status).toBe("completed");
    expect(r.repo.released).toEqual(["gen1"]);
  });

  it("HighLevel failure → runs without metadata, flagged", async () => {
    const r = await run({ scripts: [{ text: LOOM }], calendarsStatus: 500 });
    expect(r.status).toBe("completed");
    expect(r.repo.finished[0]?.flags).toContain("highlevel-metadata-unavailable");
    expect(r.llm.requests[0]?.messages[0]?.content).not.toContain("Consultations");
    expect(r.entries.some((e) => e.fields.step === "metadata" && e.fields.reason === "http_error")).toBe(true);
  });

  it("progress is written on stage changes and throttled while streaming, never per token", async () => {
    const r = await run({ scripts: [{ text: LOOM, chunkSize: 1, chunkMs: 1 }] });
    const tokens = r.events.filter((e) => e.event === "token").length;
    expect(tokens).toBeGreaterThan(500);
    // planning, generating, validating, saving + at most one throttled write per 2 s of a ~1.2 s stream.
    expect(r.repo.progress.length).toBeLessThanOrEqual(6);
    expect(r.repo.progress.map((p) => p.stage)).toEqual(expect.arrayContaining(["planning", "generating", "validating", "saving"]));
    const last = r.repo.progress[r.repo.progress.length - 1];
    expect(last).toMatchObject({ status: "saving", filesDone: ["src/main.ts", "src/App.vue", "src/components/ContactList.vue"] });
    expect(r.repo.progress.find((p) => p.stage === "generating")?.plan?.provided).toBe(true);
  });

  it("a slow stream gets throttled progress writes with the current file", async () => {
    const r = await run({ scripts: [{ text: LOOM, chunkSize: 20, chunkMs: 500 }] });
    const streaming = r.repo.progress.filter((p) => p.stage === "generating");
    expect(streaming.length).toBeGreaterThan(2);
    expect(streaming.some((p) => p.currentFile === "src/App.vue")).toBe(true);
    expect(streaming.every((p) => p.firstTokenAtMs !== undefined)).toBe(true);
  });

  it.each([
    ["completed", { scripts: [{ text: LOOM }] }],
    ["refused", { scripts: [{ text: '<refuse reason="No."/>' }] }],
    ["failed (model)", { scripts: [{ error: { failureCause: "api" as const } }] }],
    ["failed (budget)", { scripts: [], env: { GENERATION_MAX_INPUT_TOKENS: "100" } }],
    ["failed (save)", { scripts: [{ text: LOOM }], repo: { saveError: new Error("firestore down") } }],
    ["failed (record)", { scripts: [], repo: { createRunError: new Error("firestore down") } }],
  ] as [string, SetupOptions][])("lock released and a last event sent: %s", async (_name, opts) => {
    const r = await run(opts);
    expect(r.repo.released).toEqual(["gen1"]);
    expect(r.repo.order[r.repo.order.length - 1]).toBe("releaseLock");
    expect(["done", "error"]).toContain(r.last?.event);
  });

  it("an unexpected error → failed internal, recorded and logged", async () => {
    const r = await run({ scripts: [{ text: LOOM }], repo: { saveError: new Error("firestore down") } });
    expect(r.status).toBe("failed");
    expect(errorOf(r.last)).toMatchObject({ type: type("internal"), status: 500 });
    expect(r.repo.finished[0]?.status).toBe("failed");
    expect(r.entries.some((e) => e.level === "error" && e.fields.step === "saving")).toBe(true);
  });

  it("the project deleted mid-run → failed not-found, nothing saved", async () => {
    const { SaveError } = await import("./repo.js");
    const r = await run({ scripts: [{ text: LOOM }], repo: { saveError: new SaveError("project-not-found", "gone") } });
    expect(r.status).toBe("failed");
    expect(errorOf(r.last).type).toBe(type("not-found"));
  });
});
