// Firestore access for hand saves of project files (S7 AC2). The only module
// here that touches Firestore, so the routes can be tested with a fake repo.
//
// Reads projects/{projectId}, locks/{uid} (written by generation, S6) and
// projects/{projectId}/files; writes one file and the project's
// hasUnsnapshottedEdits flag. No new fields: the file keeps ownerId, path and
// schemaVersion from the generation that created it.
import { Timestamp, type DocumentData, type Firestore } from "firebase-admin/firestore";

import { LOCKS_COLLECTION } from "../generation/repo.js";
import { RESERVED_PATHS, SERVER_OWNED_PATHS } from "../generation/validator.js";
import { encodePath } from "../lib/paths.js";

export interface SaveFileInput {
  uid: string;
  projectId: string;
  /** Canonical (already normalised), and not server-owned or reserved. */
  path: string;
  content: string;
  /** The project cap: the model-written files' UTF-8 bytes after the save must not exceed it. */
  maxProjectBytes: number;
}

export interface SavedFile {
  path: string;
  /** UTF-8 bytes. */
  size: number;
  /** Epoch ms. */
  updatedAtMs: number;
}

export type SaveFileResult =
  | { ok: true; file: SavedFile }
  /** Missing, someone else's or deleted: all the same to the caller (the S4 404). */
  | { ok: false; kind: "project-not-found" }
  | { ok: false; kind: "file-not-found" }
  /** A generation of this project holds the caller's lock. */
  | { ok: false; kind: "generation-in-progress" }
  /** The project would be over the cap; `totalBytes` is what it would be. */
  | { ok: false; kind: "project-too-large"; totalBytes: number };

export interface FilesRepo {
  /**
   * In one transaction: checks the project, the lock, the file and the project
   * cap, then writes the file (content, size, updatedAt, updatedBy "user") and
   * the project (hasUnsnapshottedEdits true, updatedAt). Nothing is written
   * when a check fails.
   */
  saveFile(input: SaveFileInput): Promise<SaveFileResult>;
}

export function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

/** Counted against the project cap: what the model writes, as in the generation validator. */
const countsTowardCap = (path: string) => !SERVER_OWNED_PATHS.includes(path) && !RESERVED_PATHS.includes(path);

/** A lock blocks the save only while it is unexpired and held for this project (spec small call e). */
function lockBlocks(data: DocumentData | undefined, projectId: string, nowMs: number): boolean {
  if (data === undefined || data.projectId !== projectId) return false;
  const expiresAt: unknown = data.expiresAt;
  return expiresAt instanceof Timestamp && expiresAt.toMillis() > nowMs;
}

/** `db` is a getter so firebase-admin initialises on first use, not at import. */
export function firestoreFilesRepo(db: () => Firestore, now: () => number = Date.now): FilesRepo {
  return {
    async saveFile(input) {
      const fs = db();
      const projectRef = fs.collection("projects").doc(input.projectId);
      const filesCol = projectRef.collection("files");
      const fileRef = filesCol.doc(encodePath(input.path));
      const lockRef = fs.collection(LOCKS_COLLECTION).doc(input.uid);

      return fs.runTransaction(async (tx): Promise<SaveFileResult> => {
        // Read the clock inside the callback: a retried transaction decides afresh.
        const nowMs = now();
        // Reading the lock pins it: a generation claiming it while this runs makes one of the two retry.
        const [projectSnap, lockSnap, fileSnap] = await tx.getAll(projectRef, lockRef, fileRef);
        const project = projectSnap?.data();
        if (project === undefined || project.ownerId !== input.uid || project.deletedAt !== null) {
          return { ok: false, kind: "project-not-found" };
        }
        if (lockBlocks(lockSnap?.data(), input.projectId, nowMs)) return { ok: false, kind: "generation-in-progress" };
        if (fileSnap === undefined || !fileSnap.exists) return { ok: false, kind: "file-not-found" };

        // At most the generation file cap plus the server-owned files (S7 plan question 3).
        const filesSnap = await tx.get(filesCol);
        let totalBytes = 0;
        for (const doc of filesSnap.docs) {
          const path = String(doc.get("path"));
          if (!countsTowardCap(path)) continue;
          totalBytes += path === input.path ? utf8Bytes(input.content) : utf8Bytes(String(doc.get("content") ?? ""));
        }
        if (totalBytes > input.maxProjectBytes) return { ok: false, kind: "project-too-large", totalBytes };

        const size = utf8Bytes(input.content);
        const t = Timestamp.fromMillis(nowMs);
        tx.update(fileRef, { content: input.content, size, updatedAt: t, updatedBy: "user" });
        tx.update(projectRef, { hasUnsnapshottedEdits: true, updatedAt: t });
        return { ok: true, file: { path: input.path, size, updatedAtMs: nowMs } };
      });
    },
  };
}
