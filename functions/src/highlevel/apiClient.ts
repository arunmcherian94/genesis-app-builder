// Calls one HighLevel operation from the spec files (D15a, D15e): circuit
// breaker first, then the request built from the entry (locationId injected
// from the caller, never from the app), each attempt bounded by a timeout and
// the call by an overall deadline, reads retried, the result normalised to
// `{items, nextCursor}` or `{item}`.
//
// Results are values, not exceptions. An error carries HighLevel's status,
// the attempt count and its Retry-After, never the response body (bodies can
// echo personal data) or the token.

import { CircuitBreaker, type CallOutcome } from "./breaker.js";
import type { FetchFn } from "./oauthClient.js";
import { parseRetryAfter, runWithRetry, type AttemptOutcome, type RetryPolicy } from "./retry.js";
import type { ListOperationSpec, OperationSpec, Pagination, ParamError } from "./spec/index.js";

export interface ApiClientDeps {
  /** config.highLevel.apiBaseUrl */
  apiBaseUrl: string;
  /** config.highLevel.requestTimeoutMs: the most one attempt may take. */
  requestTimeoutMs: number;
  /** config.gateway.deadlineMs: the most the whole call may take, retries included. */
  deadlineMs: number;
  /** From config.gateway (readRetryMaxAttempts, readRetryBaseDelayMs, readRetryMaxDelayMs). */
  retry: RetryPolicy;
  breaker: CircuitBreaker;
  /** Defaults to the global fetch; tests pass recorded responses. */
  fetch?: FetchFn;
  now?: () => number;
  random?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export interface CallInput {
  op: OperationSpec;
  /** The app's params, already valid against `op.params`. */
  params: Record<string, unknown>;
  /** From the preview pass, never from the params. */
  locationId: string;
  accessToken: string;
  deps: ApiClientDeps;
}

export interface ListData {
  items: unknown[];
  nextCursor: string | null;
}

export interface ItemData {
  item: Record<string, unknown>;
}

/**
 * Why a call failed. `attempts` is 0 when HighLevel was never called.
 * - `invalid_params`: the cursor (or a path param) can't be used; field errors.
 * - `breaker_open`: the sub-account's breaker is open; retry after the cooldown.
 * - `http_error`: HighLevel's final answer was not 2xx (`retryAfterSeconds` from its header).
 * - `timeout` / `network`: no answer from HighLevel on the last attempt.
 * - `invalid_response`: a 2xx whose body isn't the documented JSON shape.
 */
export type CallError =
  | { kind: "invalid_params"; errors: ParamError[]; attempts: 0 }
  | { kind: "breaker_open"; retryAfterSeconds: number; attempts: 0 }
  | { kind: "http_error"; hlStatus: number; attempts: number; retryAfterSeconds?: number }
  | { kind: "timeout"; attempts: number }
  | { kind: "network"; attempts: number }
  | { kind: "invalid_response"; hlStatus: number; attempts: number };

export type CallResult =
  | { ok: true; data: ListData | ItemData; hlStatus: number; attempts: number }
  | { ok: false; error: CallError };

const MS_PER_SECOND = 1000;
const HTTP_TOO_MANY_REQUESTS = 429;
const HTTP_SERVER_ERROR_MIN = 500;

/** Most values in a contacts `searchAfter` array accepted back from a cursor (HighLevel sends two). */
const MAX_SEARCH_AFTER_VALUES = 10;
/** Longest string value inside a decoded `searchAfter` array. */
const MAX_SEARCH_AFTER_STRING_LENGTH = 256;
/** Same rule as the spec's ID_SCHEMA, for an ID that comes back inside a cursor. */
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function callOperation(input: CallInput): Promise<CallResult> {
  const { op, params, locationId, accessToken, deps } = input;
  const now = deps.now ?? Date.now;

  const built = buildRequest(op, params, locationId, deps.apiBaseUrl);
  if ("errors" in built) return { ok: false, error: { kind: "invalid_params", errors: built.errors, attempts: 0 } };

  const decision = deps.breaker.acquire(locationId);
  if (!decision.allowed) {
    return { ok: false, error: { kind: "breaker_open", retryAfterSeconds: decision.retryAfterSeconds, attempts: 0 } };
  }

  const deadlineAt = now() + deps.deadlineMs;
  // Neutral unless the call ends: an unexpected throw must not count as
  // HighLevel's fault, but must still free a half-open trial slot.
  let outcome: CallOutcome = "neutral";
  try {
    const { result, attempts } = await runWithRetry(
      op.risk,
      () =>
        attempt(built, accessToken, {
          fetch: deps.fetch ?? fetch,
          timeoutMs: Math.min(deps.requestTimeoutMs, deadlineAt - now()),
          now,
        }),
      {
        policy: deps.retry,
        deadlineAt,
        clock: { now, random: deps.random ?? Math.random, sleep: deps.sleep ?? defaultSleep },
      },
    );
    outcome = breakerOutcome(result.outcome);
    return toCallResult(op, params, result, attempts);
  } finally {
    deps.breaker.record(decision.ticket, outcome);
  }
}

// ---------- request ----------

interface BuiltRequest {
  url: string;
  init: { method: string; headers: Record<string, string>; body?: string };
}

function buildRequest(
  op: OperationSpec,
  params: Record<string, unknown>,
  locationId: string,
  apiBaseUrl: string,
): BuiltRequest | { errors: ParamError[] } {
  const values: Record<string, unknown> = { ...op.defaults, ...withoutUndefined(params) };
  delete values.cursor;

  const query = new URLSearchParams();
  const body: Record<string, unknown> = {};
  if (op.locationId === "query") query.set("locationId", locationId);
  if (op.locationId === "body") body.locationId = locationId;

  if (op.kind === "list" && typeof params.cursor === "string") {
    const token = decodeCursor(op.pagination, params.cursor);
    if (token === undefined) return { errors: [{ path: "/cursor", message: "is not a cursor from this operation" }] };
    if (op.pagination.style === "searchAfter") body.searchAfter = token;
    if (op.pagination.style === "startAfterDate") query.set("startAfterDate", String(token));
    if (op.pagination.style === "lastMessageId") query.set("lastMessageId", String(token));
  }

  let path = op.path;
  for (const [name, value] of Object.entries(values)) {
    const target = op.paramsIn[name];
    if (target === "path") {
      const encoded = encodeURIComponent(String(value));
      path = path.replace(`{${name}}`, () => encoded);
    }
    else if (target === "query") query.set(name, String(value));
    else if (target === "body") body[name] = value;
  }
  const missing = [...path.matchAll(/\{(\w+)\}/g)].map((m) => ({ path: `/${m[1]}`, message: "is required" }));
  if (missing.length > 0) return { errors: missing };

  const qs = query.toString();
  // Authorization is added per attempt, so the token never sits in this object.
  const headers: Record<string, string> = {
    Version: op.version,
    Accept: "application/json",
  };
  const init: BuiltRequest["init"] = { method: op.method, headers };
  if (op.method === "POST") {
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  return { url: `${apiBaseUrl}${path}${qs ? `?${qs}` : ""}`, init };
}

function withoutUndefined(params: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(params).filter(([, v]) => v !== undefined));
}

// ---------- one attempt ----------

interface AttemptResult {
  outcome: AttemptOutcome;
  /** Parsed JSON of a 2xx body; undefined when it wasn't JSON. */
  json?: unknown;
}

async function attempt(
  built: BuiltRequest,
  token: string,
  opts: { fetch: FetchFn; timeoutMs: number; now: () => number },
): Promise<AttemptResult> {
  if (opts.timeoutMs <= 0) return { outcome: { kind: "timeout" } };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs);
  try {
    const res = await opts.fetch(built.url, {
      ...built.init,
      headers: { ...built.init.headers, Authorization: `Bearer ${token}` },
      signal: controller.signal,
    });
    if (res.status >= 200 && res.status < 300) {
      // The timeout covers reading the body too.
      const text = await res.text();
      return { outcome: { kind: "response", status: res.status }, json: parseJson(text) };
    }
    // The body is never read (it may echo personal data); free the connection.
    await res.body?.cancel().catch(() => undefined);
    return {
      outcome: {
        kind: "response",
        status: res.status,
        retryAfterMs: parseRetryAfter(res.headers.get("retry-after"), opts.now()),
      },
    };
  } catch (err) {
    const timedOut = controller.signal.aborted || (err instanceof Error && err.name === "AbortError");
    return { outcome: { kind: timedOut ? "timeout" : "network" } };
  } finally {
    clearTimeout(timer);
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function breakerOutcome(outcome: AttemptOutcome): CallOutcome {
  if (outcome.kind !== "response") return "failure";
  if (outcome.status === HTTP_TOO_MANY_REQUESTS) return "neutral";
  return outcome.status >= HTTP_SERVER_ERROR_MIN ? "failure" : "success";
}

// ---------- result ----------

function toCallResult(
  op: OperationSpec,
  params: Record<string, unknown>,
  result: AttemptResult,
  attempts: number,
): CallResult {
  const { outcome } = result;
  if (outcome.kind !== "response") return { ok: false, error: { kind: outcome.kind, attempts } };
  const hlStatus = outcome.status;
  if (hlStatus < 200 || hlStatus >= 300) {
    const error: CallError = { kind: "http_error", hlStatus, attempts };
    if (outcome.retryAfterMs !== undefined) error.retryAfterSeconds = Math.ceil(outcome.retryAfterMs / MS_PER_SECOND);
    return { ok: false, error };
  }
  const data = op.kind === "list" ? normaliseList(op, params, result.json) : normaliseItem(op.itemPath, result.json);
  if (data === undefined) return { ok: false, error: { kind: "invalid_response", hlStatus, attempts } };
  return { ok: true, data, hlStatus, attempts };
}

function at(json: unknown, path: readonly string[]): unknown {
  let node = json;
  for (const key of path) {
    if (!isObject(node)) return undefined;
    node = node[key];
  }
  return node;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normaliseItem(itemPath: readonly string[], json: unknown): ItemData | undefined {
  const item = at(json, itemPath);
  return isObject(item) ? { item } : undefined;
}

function normaliseList(op: ListOperationSpec, params: Record<string, unknown>, json: unknown): ListData | undefined {
  const items = at(json, op.itemsPath);
  // Every item an object: the generated app reads fields off each one.
  if (!Array.isArray(items) || !items.every(isObject)) return undefined;
  return { items, nextCursor: nextCursor(op, params, json, items) };
}

function nextCursor(op: ListOperationSpec, params: Record<string, unknown>, json: unknown, items: unknown[]): string | null {
  const pagination = op.pagination;
  if (pagination.style === "none") return null;

  if (pagination.style === "lastMessageId") {
    const page = at(json, op.itemsPath.slice(0, -1));
    if (!isObject(page) || page.nextPage !== true) return null;
    const id = page.lastMessageId;
    return typeof id === "string" && ID_RE.test(id) ? encodeCursor(pagination, id) : null;
  }

  // A page holding fewer items than asked for is the last one.
  const limit = params[pagination.limitParam] ?? op.defaults?.[pagination.limitParam];
  if (typeof limit !== "number" || items.length < limit) return null;
  const last = items[items.length - 1];
  if (!isObject(last)) return null;

  if (pagination.style === "searchAfter") {
    return isSearchAfter(last.searchAfter) ? encodeCursor(pagination, last.searchAfter) : null;
  }
  const sortValue = conversationSortValue(last);
  return sortValue === undefined ? null : encodeCursor(pagination, sortValue);
}

/**
 * The value HighLevel's conversations search wants back as `startAfterDate`:
 * "the sort value of the last document". Its `sort[0]` when present, else its
 * `lastMessageDate` (milliseconds); which one HighLevel returns is to be
 * checked live.
 */
function conversationSortValue(conversation: Record<string, unknown>): number | undefined {
  const sort = conversation.sort;
  const candidate = Array.isArray(sort) ? sort[0] : conversation.lastMessageDate;
  return isEpochMs(candidate) ? candidate : undefined;
}

// ---------- cursor ----------

/**
 * The opaque cursor given to the app: base64url of `{p: style, v: token}`.
 * The style tag makes a cursor from one kind of operation useless on another.
 */
export function encodeCursor(pagination: Pagination, token: unknown): string {
  return Buffer.from(JSON.stringify({ p: pagination.style, v: token }), "utf8").toString("base64url");
}

/** HighLevel's pagination token inside a cursor, or undefined when it isn't a valid one for this style. */
export function decodeCursor(pagination: Pagination, cursor: string): unknown {
  let decoded: unknown;
  try {
    decoded = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch {
    return undefined;
  }
  if (!isObject(decoded) || decoded.p !== pagination.style) return undefined;
  const token = decoded.v;
  switch (pagination.style) {
    case "searchAfter":
      return isSearchAfter(token) ? token : undefined;
    case "startAfterDate":
      return isEpochMs(token) ? token : undefined;
    case "lastMessageId":
      return typeof token === "string" && ID_RE.test(token) ? token : undefined;
    case "none":
      return undefined;
  }
}

function isSearchAfter(value: unknown): value is (string | number)[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.length <= MAX_SEARCH_AFTER_VALUES &&
    value.every(
      (v) =>
        (typeof v === "number" && Number.isFinite(v)) ||
        (typeof v === "string" && v.length <= MAX_SEARCH_AFTER_STRING_LENGTH),
    )
  );
}

function isEpochMs(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
