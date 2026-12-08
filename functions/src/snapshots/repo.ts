// Firestore access for snapshot restores (S8 AC2). The only module here that
// touches Firestore, so the routes can be tested with a fake repo.
//
// Reads projects/{projectId}, locks/{uid} (written by generation, S6),
// projects/{projectId}/snapshots/{snapshotId} and the project's files; writes
// the files, up to two snapshots and the project. The document shapes are the
// ones the S6 save writes, plus updatedBy "restore" on files.
import { Timestamp, type DocumentData, type Firestore } from "firebase-admin/firestore";

import { utf8Bytes } from "../files/repo.js";
import { HIGHLEVEL_MODULE_PATH, highlevelModuleSource } from "../generation/highlevelModule.js";
import { buildManifest, manifestJson } from "../generation/manifest.js";
import {
  GENERATION_SCHEMA_VERSION,
  lockBlocks,
  LOCKS_COLLECTION,
  MAX_WRITES_PER_COMMIT,
  SaveError,
  SNAPSHOT_FORMAT,
  snapshotFiles,
} from "../generation/repo.js";
import { RESERVED_PATHS, SERVER_OWNED_PATHS } from "../generation/validator.js";
import { encodePath, MANIFEST_PATH, normalisePath } from "../lib/paths.js";

export interface RestoreInput {
  uid: string;
  projectId: string;
  snapshotId: string;
  /** Browser-side timeout of one gateway call, baked into src/lib/highlevel.ts. */
  requestTimeoutMs: number;
}

export interface Restored {
  /** The new `restore` snapshot. */
  snapshotId: string;
  /** The snapshot whose files were brought back. */
  restoredFrom: string;
  /** The snapshot of the hand edits taken first, or null when there were none. */
  manualSnapshotId: string | null;
  /** The project's new passVersion. */
  passVersion: number;
  /** Files in the project after the restore, server-owned ones included. */
  fileCount: number;
  /** Files written because their content changed (or they were missing). */
  written: number;
  /** Files deleted because the snapshot doesn't have them. */
  deleted: number;
}

export type RestoreResult =
  | { ok: true; restored: Restored }
  /** Missing, someone else's or deleted: all the same to the caller (the S4 404). */
  | { ok: false; kind: "project-not-found" }
  /** A generation of this project holds the caller's lock. */
  | { ok: false; kind: "generation-in-progress" }
  | { ok: false; kind: "snapshot-not-found" }
  /** The snapshot isn't `inline-v1`, or its files can't be read as such. */
  | { ok: false; kind: "unknown-format" };

export interface SnapshotsRepo {
  /**
   * In one transaction that reads the project, the lock, the snapshot and the
   * files at commit time:
   *  1. if the project has unsnapshotted hand edits, a `manual` snapshot of the files as they are;
   *  2. the files become the snapshot's: changed ones written (updatedBy "restore"), missing ones deleted;
   *  3. the server-owned src/lib/highlevel.ts and app.manifest.json, rebuilt as the S6 save does;
   *  4. a `restore` snapshot of the result, with restoredFrom;
   *  5. the project: latestSnapshotId, passVersion + 1, manifestFunctions, hasUnsnapshottedEdits false.
   * Nothing is written when a check fails. Throws SaveError (nothing written)
   * when the commit or a snapshot would be too large.
   */
  restore(input: RestoreInput): Promise<RestoreResult>;
}

const isServerOwnedOrReserved = (path: string) => SERVER_OWNED_PATHS.includes(path) || RESERVED_PATHS.includes(path);

/** The files of an `inline-v1` snapshot by path, or null when they aren't in that shape. */
function inlineFiles(data: DocumentData): Map<string, string> | null {
  if (data.format !== SNAPSHOT_FORMAT || !Array.isArray(data.files)) return null;
  const files = new Map<string, string>();
  for (const entry of data.files as unknown[]) {
    if (typeof entry !== "object" || entry === null) return null;
    const { path, content } = entry as { path?: unknown; content?: unknown };
    if (typeof path !== "string" || typeof content !== "string") return null;
    // Only canonical paths: anything else would make encodePath throw (a 500) further on.
    const normalised = normalisePath(path);
    if (!normalised.ok || normalised.path !== path) return null;
    files.set(path, content);
  }
  return files;
}

/** `db` is a getter so firebase-admin initialises on first use, not at import. */
export function firestoreSnapshotsRepo(db: () => Firestore, now: () => number = Date.now): SnapshotsRepo {
  return {
    async restore(input) {
      // Built once, outside the transaction: it depends only on configuration.
      const highlevelSource = highlevelModuleSource({ requestTimeoutMs: input.requestTimeoutMs });
      const fs = db();
      const projectRef = fs.collection("projects").doc(input.projectId);
      const filesCol = projectRef.collection("files");
      const snapshots = projectRef.collection("snapshots");
      const sourceRef = snapshots.doc(input.snapshotId);
      const lockRef = fs.collection(LOCKS_COLLECTION).doc(input.uid);

      return fs.runTransaction(async (tx): Promise<RestoreResult> => {
        // Read the clock inside the callback: a retried transaction decides afresh.
        const nowMs = now();
        // Reading the lock pins it: a generation claiming it while this runs makes one of the two retry.
        const [projectSnap, lockSnap, sourceSnap] = await tx.getAll(projectRef, lockRef, sourceRef);
        const project = projectSnap?.data();
        if (project === undefined || project.ownerId !== input.uid || project.deletedAt !== null) {
          return { ok: false, kind: "project-not-found" };
        }
        if (lockBlocks(lockSnap?.data(), input.projectId, nowMs)) return { ok: false, kind: "generation-in-progress" };
        const source = sourceSnap?.data();
        if (source === undefined) return { ok: false, kind: "snapshot-not-found" };
        const restoredFiles = inlineFiles(source);
        if (restoredFiles === null) return { ok: false, kind: "unknown-format" };

        const filesSnap = await tx.get(filesCol);
        const t = Timestamp.fromMillis(nowMs);

        // The project as stored (the reserved runtime file is never part of a project).
        const current = new Map<string, string>();
        for (const doc of filesSnap.docs) {
          const path = String(doc.get("path"));
          if (!RESERVED_PATHS.includes(path)) current.set(path, String(doc.get("content") ?? ""));
        }

        // The project after the restore, with the server-owned files rebuilt from it
        // (spec small call b): a restored app always matches today's gateway.
        const next = new Map<string, string>();
        for (const [path, content] of restoredFiles) if (!isServerOwnedOrReserved(path)) next.set(path, content);
        next.set(HIGHLEVEL_MODULE_PATH, highlevelSource);
        const manifest = buildManifest(next);
        next.set(MANIFEST_PATH, manifestJson(manifest));

        // Only what differs is written (plan question 2): unchanged files keep their updatedAt and updatedBy.
        const writes = [...next].filter(([path, content]) => current.get(path) !== content);
        const deletes = [...current.keys()].filter((path) => !next.has(path));

        const manual = project.hasUnsnapshottedEdits === true && current.size > 0 ? snapshotFiles(current) : null;
        const snapshot = snapshotFiles(next);
        // Manual snapshot + files + deletes + restore snapshot + project.
        const writeCount = (manual ? 1 : 0) + writes.length + deletes.length + 2;
        if (writeCount > MAX_WRITES_PER_COMMIT) {
          throw new SaveError("too-many-writes", `${writeCount} writes exceed one commit's ${MAX_WRITES_PER_COMMIT}.`);
        }

        const snapshotBase = { ownerId: input.uid, format: SNAPSHOT_FORMAT, schemaVersion: GENERATION_SCHEMA_VERSION };
        let manualSnapshotId: string | null = null;
        if (manual) {
          const ref = snapshots.doc();
          manualSnapshotId = ref.id;
          // One millisecond earlier, so a list by createdAt puts it before the restore snapshot.
          tx.create(ref, {
            ...snapshotBase,
            source: "manual",
            generationId: null,
            restoredFrom: null,
            ...manual,
            createdAt: Timestamp.fromMillis(nowMs - 1),
          });
        }

        for (const [path, content] of writes) {
          tx.set(filesCol.doc(encodePath(path)), {
            ownerId: input.uid,
            path,
            content,
            size: utf8Bytes(content),
            updatedAt: t,
            updatedBy: "restore",
            schemaVersion: GENERATION_SCHEMA_VERSION,
          });
        }
        for (const path of deletes) tx.delete(filesCol.doc(encodePath(path)));

        const snapshotRef = snapshots.doc();
        tx.create(snapshotRef, {
          ...snapshotBase,
          source: "restore",
          generationId: null,
          restoredFrom: input.snapshotId,
          ...snapshot,
          createdAt: t,
        });

        const passVersion = Number(project.passVersion) + 1;
        tx.update(projectRef, {
          latestSnapshotId: snapshotRef.id,
          passVersion,
          manifestFunctions: manifest.functions,
          hasUnsnapshottedEdits: false,
          updatedAt: t,
        });

        return {
          ok: true,
          restored: {
            snapshotId: snapshotRef.id,
            restoredFrom: input.snapshotId,
            manualSnapshotId,
            passVersion,
            fileCount: next.size,
            written: writes.length,
            deleted: deletes.length,
          },
        };
      });
    },
  };
}
