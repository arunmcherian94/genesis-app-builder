// Snapshot restores (S8 AC2). No HTTP here (routes.ts maps the results to
// statuses and problems).
//
// Logging: one "snapshots" line per restore, with requestId, uid, projectId,
// snapshotId, outcome and file counts. Never file content: user code.
import type { components } from "../generated/api.js";
import { SaveError } from "../generation/repo.js";
import type { Logger } from "../lib/logger.js";
import type { SnapshotsRepo } from "./repo.js";

export type SnapshotRestored = components["schemas"]["SnapshotRestored"];

export interface SnapshotsDeps {
  repo: SnapshotsRepo;
}

export interface SnapshotsContext {
  deps: SnapshotsDeps;
  /** Browser-side timeout of one gateway call (GENERATION_PREVIEW_REQUEST_TIMEOUT_MS), as the S6 save uses it. */
  requestTimeoutMs: number;
  logger: Logger;
}

export type RestoreOutcome =
  | { ok: true; restored: SnapshotRestored }
  | { ok: false; kind: "project-not-found" | "generation-in-progress" | "snapshot-not-found" | "unknown-format" };

export async function restoreSnapshot(
  ctx: SnapshotsContext,
  uid: string,
  projectId: string,
  snapshotId: string,
  requestId: string,
): Promise<RestoreOutcome> {
  const base = { requestId, step: "restore", uid, projectId, snapshotId };
  let result;
  try {
    result = await ctx.deps.repo.restore({ uid, projectId, snapshotId, requestTimeoutMs: ctx.requestTimeoutMs });
  } catch (err) {
    // The error mapper still answers 500; this keeps the per-restore line complete.
    if (err instanceof SaveError) ctx.logger.warn("snapshots", { ...base, outcome: err.code });
    throw err;
  }
  if (!result.ok) {
    ctx.logger.warn("snapshots", { ...base, outcome: result.kind });
    return result;
  }
  const { fileCount, written, deleted, ...restored } = result.restored;
  ctx.logger.info("snapshots", {
    ...base,
    outcome: "restored",
    newSnapshotId: restored.snapshotId,
    manualSnapshot: restored.manualSnapshotId !== null,
    passVersion: restored.passVersion,
    fileCount,
    written,
    deleted,
  });
  return { ok: true, restored };
}
