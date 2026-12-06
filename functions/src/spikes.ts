// Spikes (S1 only, removed before merge). Temporary experiments:
//  (a) a streamed response reaches the browser incrementally,
//  (b) the function keeps working (and writing progress to Firestore) after
//      the client disconnects mid-stream.
import { randomUUID } from "node:crypto";

import { initializeApp, getApps } from "firebase-admin/app";
import { FieldValue, getFirestore } from "firebase-admin/firestore";
import { Router, type Response } from "express";

import type { SpikeConfig } from "./config.js";

/** Formats one Server-Sent Event frame. */
export function sseEvent(name: string, data: unknown): string {
  return `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function db() {
  if (getApps().length === 0) initializeApp();
  return getFirestore();
}

export function createSpikesRouter(config: SpikeConfig): Router {
  const router = Router();

  router.post("/stream", (_req, res) => {
    void runStream(res, config);
  });

  router.get("/stream/:runId", async (req, res) => {
    const snap = await db().collection("spikes").doc(req.params.runId).get();
    if (!snap.exists) {
      res.status(404).json({ error: "not found" });
      return;
    }
    res.status(200).json(snap.data());
  });

  return router;
}

async function runStream(res: Response, config: SpikeConfig): Promise<void> {
  const runId = randomUUID();
  const startMs = Date.now();
  let disconnected = false;
  let ticks = 0;
  const doc = db().collection("spikes").doc(runId);

  res.status(200);
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders();

  // `close` fires when the connection ends, whether we ended it or the client
  // left. Only a close before our own end() counts as a disconnect.
  res.on("close", () => {
    if (res.writableFinished || disconnected) return;
    disconnected = true;
    doc.update({ clientDisconnectedAt: FieldValue.serverTimestamp() }).catch(() => undefined);
  });

  const write = (name: string, data: unknown) => {
    if (disconnected || res.writableEnded || res.destroyed) return;
    res.write(sseEvent(name, data));
  };

  try {
    await doc.set({
      status: "running",
      ticks: 0,
      startedAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
      clientDisconnectedAt: null,
    });
    console.log(JSON.stringify({ stage: "spike-stream-start", runId, disconnected }));
    write("start", { runId, protocol: 1 });

    let lastProgressMs = startMs;
    while (Date.now() - startMs < config.durationMs) {
      await sleep(config.tokenIntervalMs);
      ticks += 1;
      write("token", { i: ticks, t: Date.now() - startMs });
      if (Date.now() - lastProgressMs >= config.progressIntervalMs) {
        lastProgressMs = Date.now();
        await doc.update({ ticks, updatedAt: FieldValue.serverTimestamp() });
      }
    }

    await doc.update({
      status: "completed",
      ticks,
      completedAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });
    write("done", { ticks });
    console.log(JSON.stringify({ stage: "spike-stream-end", runId, ticks, disconnected }));
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    console.log(JSON.stringify({ stage: "spike-stream-failed", runId, ticks, disconnected, message }));
    await doc.set({ status: "failed", error: message, ticks }, { merge: true }).catch(() => undefined);
  } finally {
    if (!res.writableEnded && !res.destroyed) res.end();
  }
}
