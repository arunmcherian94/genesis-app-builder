// The SSE writer over a stand-in response: headers, frame format, increasing
// ids, heartbeat timing, and no writes (and no throws) after the client left.
import { EventEmitter } from "node:events";

import type { Response } from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { openSse, SSE_CONTENT_TYPE } from "./sse.js";

class FakeResponse extends EventEmitter {
  statusCode = 0;
  headers: Record<string, string> = {};
  flushed = false;
  chunks: string[] = [];
  writableEnded = false;
  destroyed = false;
  throwOnWrite = false;

  status(code: number) {
    this.statusCode = code;
    return this;
  }
  setHeader(name: string, value: string) {
    this.headers[name] = value;
  }
  flushHeaders() {
    this.flushed = true;
  }
  write(chunk: string) {
    if (this.throwOnWrite) throw new Error("socket gone");
    this.chunks.push(chunk);
    return true;
  }
  end() {
    this.writableEnded = true;
  }
}

function open(heartbeatMs = 1000) {
  const res = new FakeResponse();
  const sse = openSse(res as unknown as Response, { heartbeatMs });
  return { res, sse };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("openSse", () => {
  it("sets the stream headers and flushes them at once", () => {
    const { res } = open();
    expect(res.statusCode).toBe(200);
    expect(res.headers).toEqual({
      "Content-Type": SSE_CONTENT_TYPE,
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    expect(res.flushed).toBe(true);
  });

  it("writes id, event and one-line JSON data, with increasing ids", () => {
    const { res, sse } = open();
    sse.send("meta", { generationId: "g1", protocol: 1 });
    sse.send("token", { path: "src/App.vue", text: "line 1\nline 2" });
    expect(res.chunks).toEqual([
      'id: 1\nevent: meta\ndata: {"generationId":"g1","protocol":1}\n\n',
      'id: 2\nevent: token\ndata: {"path":"src/App.vue","text":"line 1\\nline 2"}\n\n',
    ]);
  });

  it("sends a heartbeat every interval, numbered with the other events", () => {
    const { res, sse } = open(1000);
    sse.send("stage", { name: "checking", round: 0 });
    vi.advanceTimersByTime(999);
    expect(res.chunks).toHaveLength(1);
    vi.advanceTimersByTime(1);
    vi.advanceTimersByTime(1000);
    expect(res.chunks.slice(1)).toEqual(["id: 2\nevent: heartbeat\ndata: {}\n\n", "id: 3\nevent: heartbeat\ndata: {}\n\n"]);
  });

  it("after the client closes: writes are no-ops, the heartbeat stops, nothing throws", () => {
    const { res, sse } = open(1000);
    sse.send("meta", {});
    res.emit("close");
    expect(sse.closed).toBe(true);
    expect(() => sse.send("token", { text: "x" })).not.toThrow();
    vi.advanceTimersByTime(5000);
    expect(res.chunks).toHaveLength(1);
    expect(() => sse.end()).not.toThrow();
    expect(res.writableEnded).toBe(false);
  });

  it("a write that throws marks the stream closed instead of throwing", () => {
    const { res, sse } = open();
    res.throwOnWrite = true;
    expect(() => sse.send("meta", {})).not.toThrow();
    expect(sse.closed).toBe(true);
  });

  it("end() stops the heartbeat and ends the response once", () => {
    const { res, sse } = open(1000);
    sse.end();
    sse.end();
    expect(res.writableEnded).toBe(true);
    expect(sse.closed).toBe(true);
    vi.advanceTimersByTime(5000);
    sse.send("done", {});
    expect(res.chunks).toEqual([]);
  });
});
