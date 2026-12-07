import { describe, expect, it, vi } from "vitest";

import { callOperation, decodeCursor, encodeCursor, type ApiClientDeps, type ListData } from "./apiClient.js";
import { CircuitBreaker } from "./breaker.js";
import type { FetchFn } from "./oauthClient.js";
import { getOperation, type OperationSpec } from "./spec/index.js";

const BASE = "https://hl.test";
const TOKEN = "at-secret-1";
const LOCATION = "loc-1";

function op(resource: string, operation: string): OperationSpec {
  const found = getOperation(resource, operation);
  if (found === undefined) throw new Error("unknown op");
  return found;
}

// Response shapes recorded from HighLevel's API reference (fake values).
const SEARCH_PAGE = {
  contacts: [
    { id: "c1", firstName: "Ada", searchAfter: [1730700000000, "c1"] },
    { id: "c2", firstName: "Bo", searchAfter: [1730700000001, "c2"] },
  ],
  total: 5,
};
const CONTACT = { contact: { id: "c1", firstName: "Ada" } };
const MESSAGES = { messages: { lastMessageId: "m2", nextPage: true, messages: [{ id: "m1" }, { id: "m2" }] } };

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });
}

/** A fetch that returns the given responses in order (the last repeats). */
function recorded(...responses: (() => Response)[]) {
  let i = 0;
  return vi.fn<FetchFn>(async () => {
    const next = responses[Math.min(i, responses.length - 1)] as () => Response;
    i += 1;
    return next();
  });
}

function deps(fetch: FetchFn, overrides: Partial<ApiClientDeps> = {}): ApiClientDeps {
  return {
    apiBaseUrl: BASE,
    requestTimeoutMs: 1000,
    deadlineMs: 5000,
    retry: { maxAttempts: 3, baseDelayMs: 10, maxDelayMs: 100 },
    breaker: new CircuitBreaker({ failureThreshold: 5, cooldownSeconds: 30 }),
    fetch,
    sleep: async () => undefined,
    random: () => 0,
    ...overrides,
  };
}

function call(o: OperationSpec, params: Record<string, unknown>, d: ApiClientDeps) {
  return callOperation({ op: o, params, locationId: LOCATION, accessToken: TOKEN, deps: d });
}

describe("callOperation", () => {
  it("contacts.search sends locationId from the caller, Version and bearer", async () => {
    const fetch = recorded(() => json(200, SEARCH_PAGE));
    await call(op("contacts", "search"), { query: "ada" }, deps(fetch));

    const [url, init] = fetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`${BASE}/contacts/search`);
    expect(init.method).toBe("POST");
    expect(init.headers).toEqual({
      Authorization: `Bearer ${TOKEN}`,
      Version: "v3",
      Accept: "application/json",
      "Content-Type": "application/json",
    });
    // pageLimit comes from the entry's defaults; locationId from the caller.
    expect(JSON.parse(String(init.body))).toEqual({ locationId: LOCATION, query: "ada", pageLimit: 20 });
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it("a GET puts locationId and params in the query string and fills path params", async () => {
    const fetch = recorded(() => json(200, { events: [] }));
    await call(
      op("calendars", "getEvents"),
      { calendarId: "cal-1", startTime: 1, endTime: 2 },
      deps(fetch),
    );
    const [url, init] = fetch.mock.calls[0] as [string, RequestInit];
    const parsed = new URL(url);
    expect(parsed.pathname).toBe("/calendars/events");
    expect(Object.fromEntries(parsed.searchParams)).toEqual({
      locationId: LOCATION,
      calendarId: "cal-1",
      startTime: "1",
      endTime: "2",
    });
    expect(init.body).toBeUndefined();

    const fetch2 = recorded(() => json(200, CONTACT));
    await call(op("contacts", "get"), { contactId: "c-1_x" }, deps(fetch2));
    expect(fetch2.mock.calls[0]?.[0]).toBe(`${BASE}/contacts/c-1_x`);
  });

  it("normalises a list with nextCursor and decodes it back", async () => {
    const fetch = recorded(() => json(200, SEARCH_PAGE));
    const search = op("contacts", "search");
    const first = await call(search, { pageLimit: 2 }, deps(fetch));
    expect(first).toMatchObject({ ok: true, hlStatus: 200, attempts: 1 });
    if (!first.ok) throw new Error("expected ok");
    const data = first.data as ListData;
    expect(data.items).toEqual(SEARCH_PAGE.contacts);
    expect(data.nextCursor).toMatch(/^[A-Za-z0-9_-]+$/);

    // The cursor goes back as HighLevel's searchAfter of the last contact.
    await call(search, { pageLimit: 2, cursor: data.nextCursor }, deps(fetch));
    const [, init] = fetch.mock.calls[1] as [string, RequestInit];
    expect(JSON.parse(String(init.body))).toEqual({
      locationId: LOCATION,
      pageLimit: 2,
      searchAfter: [1730700000001, "c2"],
    });
  });

  it("a short page has no next cursor", async () => {
    const fetch = recorded(() => json(200, SEARCH_PAGE));
    const result = await call(op("contacts", "search"), { pageLimit: 3 }, deps(fetch));
    expect(result.ok && (result.data as ListData).nextCursor).toBeNull();

    const cals = await call(op("calendars", "list"), {}, deps(recorded(() => json(200, { calendars: [{ id: "k" }] }))));
    expect(cals).toMatchObject({ ok: true, data: { items: [{ id: "k" }], nextCursor: null } });
  });

  it("pages messages with lastMessageId and nextPage", async () => {
    const fetch = recorded(() => json(200, MESSAGES));
    const messages = op("conversations", "getMessages");
    const first = await call(messages, { conversationId: "conv1" }, deps(fetch));
    if (!first.ok) throw new Error("expected ok");
    const data = first.data as ListData;
    expect(data.items).toEqual([{ id: "m1" }, { id: "m2" }]);
    await call(messages, { conversationId: "conv1", cursor: data.nextCursor }, deps(fetch));
    const url = new URL((fetch.mock.calls[1] as [string])[0]);
    expect(url.pathname).toBe("/conversations/conv1/messages");
    expect(url.searchParams.get("lastMessageId")).toBe("m2");

    const last = await call(
      messages,
      { conversationId: "conv1" },
      deps(recorded(() => json(200, { messages: { lastMessageId: "m9", nextPage: false, messages: [] } }))),
    );
    expect(last.ok && (last.data as ListData).nextCursor).toBeNull();
  });

  it("pages conversations with the last sort value as startAfterDate", async () => {
    const page = { conversations: [{ id: "v1", sort: [1700000000000] }], total: 9 };
    const fetch = recorded(() => json(200, page));
    const search = op("conversations", "search");
    const first = await call(search, { limit: 1 }, deps(fetch));
    if (!first.ok) throw new Error("expected ok");
    await call(search, { limit: 1, cursor: (first.data as ListData).nextCursor }, deps(fetch));
    const url = new URL((fetch.mock.calls[1] as [string])[0]);
    expect(url.searchParams.get("startAfterDate")).toBe("1700000000000");
    expect(url.searchParams.get("locationId")).toBe(LOCATION);
  });

  it("a malformed or foreign cursor is a /cursor field error, not a call", async () => {
    const fetch = recorded(() => json(200, SEARCH_PAGE));
    const search = op("contacts", "search");
    const foreign = encodeCursor({ style: "lastMessageId" }, "m1");
    for (const cursor of ["not_base64_json", foreign, encodeCursor({ style: "searchAfter", limitParam: "x" }, [])]) {
      const result = await call(search, { cursor }, deps(fetch));
      expect(result).toEqual({
        ok: false,
        error: { kind: "invalid_params", errors: [{ path: "/cursor", message: expect.any(String) }], attempts: 0 },
      });
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it("get returns {item}", async () => {
    const result = await call(op("contacts", "get"), { contactId: "c1" }, deps(recorded(() => json(200, CONTACT))));
    expect(result).toEqual({ ok: true, data: { item: CONTACT.contact }, hlStatus: 200, attempts: 1 });
  });

  it("a 2xx with an unexpected shape is invalid_response", async () => {
    const result = await call(op("contacts", "get"), { contactId: "c1" }, deps(recorded(() => json(200, { nope: 1 }))));
    expect(result).toEqual({ ok: false, error: { kind: "invalid_response", hlStatus: 200, attempts: 1 } });
    const notJson = await call(
      op("calendars", "list"),
      {},
      deps(recorded(() => new Response("<html>", { status: 200 }))),
    );
    expect(notJson).toEqual({ ok: false, error: { kind: "invalid_response", hlStatus: 200, attempts: 1 } });
  });

  it("a list with a non-object item is invalid_response", async () => {
    const result = await call(op("contacts", "search"), {}, deps(recorded(() => json(200, { contacts: [{ id: "c1" }, "oops"] }))));
    expect(result).toEqual({ ok: false, error: { kind: "invalid_response", hlStatus: 200, attempts: 1 } });
  });

  it("5xx is retried then succeeds", async () => {
    const fetch = recorded(
      () => json(502, { message: "bad gateway" }),
      () => json(503, { message: "unavailable" }),
      () => json(200, CONTACT),
    );
    const result = await call(op("contacts", "get"), { contactId: "c1" }, deps(fetch));
    expect(result).toMatchObject({ ok: true, hlStatus: 200, attempts: 3 });
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("a 4xx is returned at once with HighLevel's status, never its body", async () => {
    const fetch = recorded(() => json(404, { message: "Contact ada@example.com not found" }));
    const result = await call(op("contacts", "get"), { contactId: "c1" }, deps(fetch));
    expect(result).toEqual({ ok: false, error: { kind: "http_error", hlStatus: 404, attempts: 1 } });
    expect(JSON.stringify(result)).not.toContain("example.com");
    expect(JSON.stringify(result)).not.toContain(TOKEN);
  });

  it("a final 429 carries Retry-After and doesn't count against the breaker", async () => {
    const breaker = new CircuitBreaker({ failureThreshold: 1, cooldownSeconds: 30 });
    const fetch = recorded(() => json(429, {}, { "Retry-After": "7" }));
    // 7 s exceeds the 5 s deadline, so no retry is attempted.
    const result = await call(op("contacts", "get"), { contactId: "c1" }, deps(fetch, { breaker }));
    expect(result).toEqual({ ok: false, error: { kind: "http_error", hlStatus: 429, attempts: 1, retryAfterSeconds: 7 } });
    expect(breaker.acquire(LOCATION).allowed).toBe(true);
  });

  it("open breaker fails fast without fetching", async () => {
    const breaker = new CircuitBreaker({ failureThreshold: 1, cooldownSeconds: 30 });
    const failing = recorded(() => json(500, {}));
    const first = await call(op("contacts", "get"), { contactId: "c1" }, deps(failing, { breaker }));
    expect(first).toEqual({ ok: false, error: { kind: "http_error", hlStatus: 500, attempts: 3 } });

    const fetch = recorded(() => json(200, CONTACT));
    const result = await call(op("contacts", "get"), { contactId: "c1" }, deps(fetch, { breaker }));
    expect(result).toEqual({ ok: false, error: { kind: "breaker_open", retryAfterSeconds: 30, attempts: 0 } });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("timeout counts as a failure", async () => {
    const breaker = new CircuitBreaker({ failureThreshold: 1, cooldownSeconds: 30 });
    // Never answers; only the abort signal ends it.
    const hanging = vi.fn<FetchFn>(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
        }),
    );
    const result = await call(
      op("contacts", "get"),
      { contactId: "c1" },
      deps(hanging, { breaker, requestTimeoutMs: 10, retry: { maxAttempts: 2, baseDelayMs: 1, maxDelayMs: 1 } }),
    );
    expect(result).toEqual({ ok: false, error: { kind: "timeout", attempts: 2 } });
    expect(breaker.acquire(LOCATION).allowed).toBe(false);
  });

  it("a network error is reported as network and counts as a failure", async () => {
    const breaker = new CircuitBreaker({ failureThreshold: 1, cooldownSeconds: 30 });
    const broken = vi.fn<FetchFn>(async () => {
      throw new TypeError("fetch failed");
    });
    const result = await call(op("contacts", "get"), { contactId: "c1" }, deps(broken, { breaker }));
    expect(result).toEqual({ ok: false, error: { kind: "network", attempts: 3 } });
    expect(breaker.acquire(LOCATION).allowed).toBe(false);
  });

  it("each attempt's timeout is cut to the time left before the deadline", async () => {
    let now = 0;
    const seen: number[] = [];
    const realSetTimeout = globalThis.setTimeout;
    const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms?: number) => {
      seen.push(ms ?? 0);
      return realSetTimeout(fn, 0);
    }) as typeof setTimeout);
    try {
      const fetch = vi.fn<FetchFn>(async () => {
        now += 4000; // each attempt takes 4 s of the 5 s deadline
        return json(503, {});
      });
      await call(
        op("contacts", "get"),
        { contactId: "c1" },
        deps(fetch, { now: () => now, requestTimeoutMs: 3000, deadlineMs: 5000 }),
      );
      expect(seen[0]).toBe(3000); // the request timeout
      expect(seen[1]).toBe(1000); // what's left of the deadline
    } finally {
      spy.mockRestore();
    }
  });
});

describe("cursor codec", () => {
  it("round-trips each style and rejects junk", () => {
    const sa = { style: "searchAfter", limitParam: "pageLimit" } as const;
    expect(decodeCursor(sa, encodeCursor(sa, [1, "a"]))).toEqual([1, "a"]);
    expect(decodeCursor(sa, encodeCursor(sa, [{ x: 1 }]))).toBeUndefined();
    expect(decodeCursor(sa, encodeCursor(sa, new Array(11).fill(1)))).toBeUndefined();
    const sd = { style: "startAfterDate", limitParam: "limit" } as const;
    expect(decodeCursor(sd, encodeCursor(sd, 1700000000000))).toBe(1700000000000);
    expect(decodeCursor(sd, encodeCursor(sd, -1))).toBeUndefined();
    const lm = { style: "lastMessageId" } as const;
    expect(decodeCursor(lm, encodeCursor(lm, "m1"))).toBe("m1");
    expect(decodeCursor(lm, encodeCursor(lm, "../x"))).toBeUndefined();
    expect(decodeCursor(lm, "")).toBeUndefined();
  });
});
