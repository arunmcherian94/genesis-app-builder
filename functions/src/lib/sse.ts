// Server-sent events over an Express response (S6 AC6, D15f). One writer per
// stream: it sets the headers, numbers every event, sends a heartbeat so
// proxies and the browser keep the connection open while the model is quiet,
// and turns every write after the client went away into a no-op. The run
// behind the stream never depends on the client (AC10): writes never throw.
//
// Wire format of one event:
//   id: <n>\nevent: <name>\ndata: <json>\n\n
// with n = 1, 2, 3, … across every event of the stream, heartbeats included.
import type { Response } from "express";

export const SSE_CONTENT_TYPE = "text/event-stream; charset=utf-8";

export const HEARTBEAT_EVENT = "heartbeat";

export interface SseOptions {
  /** Interval of the heartbeat event, in milliseconds (GENERATION_HEARTBEAT_MS). */
  heartbeatMs: number;
}

export interface SseWriter {
  /** Writes one event; a no-op once the client is gone or the stream ended. */
  send(event: string, data: unknown): void;
  /** True once the client closed the connection or `end()` ran. */
  readonly closed: boolean;
  /** Stops the heartbeat and ends the response (idempotent). */
  end(): void;
}

/**
 * Starts the stream on `res`: status 200, the SSE headers, flushed at once
 * so the client sees the response begin before the first event.
 * - `Cache-Control: no-cache`: no proxy or browser may cache or replay it.
 * - `Connection: keep-alive`: one long response.
 * - `X-Accel-Buffering: no`: tells buffering proxies (nginx-style, as in
 *   front of some hosts) to pass each write through at once.
 */
export function openSse(res: Response, options: SseOptions): SseWriter {
  let nextId = 1;
  let closed = false;

  res.status(200);
  res.setHeader("Content-Type", SSE_CONTENT_TYPE);
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders();

  const write = (event: string, data: unknown): void => {
    if (closed || res.writableEnded || res.destroyed) return;
    // JSON.stringify never emits a raw newline, so `data:` stays one line.
    const frame = `id: ${nextId}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    nextId += 1;
    try {
      res.write(frame);
    } catch {
      // The socket went away between the check and the write: same as closed.
      closed = true;
    }
  };

  const heartbeat = setInterval(() => write(HEARTBEAT_EVENT, {}), options.heartbeatMs);

  const stop = (): void => {
    closed = true;
    clearInterval(heartbeat);
  };
  res.on("close", stop);

  return {
    send: write,
    get closed() {
      return closed;
    },
    end() {
      const wasOpen = !closed;
      stop();
      if (wasOpen && !res.writableEnded) {
        try {
          res.end();
        } catch {
          // Already torn down; nothing left to end.
        }
      }
    },
  };
}
