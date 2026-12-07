// Firestore access for projects (S4). The only module here that touches
// Firestore, so service.ts can be tested with an in-memory repo.
//
// Document projects/{autoId} (D20), browser-read by its owner:
//   ownerId, name, description, locationId, deletedAt (null until soft-deleted),
//   passVersion, latestSnapshotId, manifestFunctions, hasUnsnapshottedEdits,
//   schemaVersion, createdAt, updatedAt
// manifestFunctions and hasUnsnapshottedEdits came with S6 (additive, so
// schemaVersion stays 1); a document without them reads as null / false.
// Reads users/{uid}/locations/{locationId} (written by the OAuth flow) to
// check the sub-account on create.
import { Timestamp, type DocumentData, type DocumentSnapshot, type Firestore } from "firebase-admin/firestore";

/** Schema version of projects documents (browser-read, additive changes only). */
export const PROJECT_SCHEMA_VERSION = 1;

/** First preview-pass version of a project (D12); bumping it revokes old passes. */
export const INITIAL_PASS_VERSION = 1;

/** A project as the service sees it: no ownerId or deletedAt (only live, owned ones are returned). */
export interface ProjectRecord {
  id: string;
  name: string;
  description: string;
  locationId: string;
  passVersion: number;
  latestSnapshotId: string | null;
  /**
   * The HighLevel functions the code calls, from the last generation's
   * manifest; the preview pass allows only these. Null until a generation
   * saved files (the pass then allows every read function).
   */
  manifestFunctions: string[] | null;
  /** True when files were edited by hand since the latest snapshot (set by the file save, cleared by any snapshot). */
  hasUnsnapshottedEdits: boolean;
  schemaVersion: number;
  /** Epoch ms. */
  createdAtMs: number;
  /** Epoch ms. */
  updatedAtMs: number;
}

export interface NewProject {
  uid: string;
  name: string;
  description: string;
  locationId: string;
}

export interface ProjectChanges {
  name?: string;
  description?: string;
}

/** Create refused: the sub-account is not one of the caller's connected ones. */
export const LOCATION_NOT_CONNECTED = "location_not_connected";

export interface ProjectsRepo {
  /**
   * Creates the project in a transaction that first reads the caller's
   * users/{uid}/locations/{locationId}. Missing or not `connected`: nothing
   * is written and LOCATION_NOT_CONNECTED is returned.
   */
  create(input: NewProject, nowMs: number): Promise<ProjectRecord | typeof LOCATION_NOT_CONNECTED>;
  /** The caller's non-deleted projects, newest first, at most `limit`. */
  list(uid: string, limit: number): Promise<ProjectRecord[]>;
  /** The project if it exists, is the caller's and is not deleted; else null. */
  get(uid: string, id: string): Promise<ProjectRecord | null>;
  /** Applies the changes and bumps updatedAt, in a transaction; null when get() would be. */
  update(uid: string, id: string, changes: ProjectChanges, nowMs: number): Promise<ProjectRecord | null>;
  /** Sets deletedAt and updatedAt, in a transaction; false when get() would be null. */
  softDelete(uid: string, id: string, nowMs: number): Promise<boolean>;
}

/**
 * The project in `snap` if it is the caller's and not deleted. A missing,
 * foreign or deleted project all read as null, so callers cannot tell them
 * apart (the API answers the same 404 for each).
 */
function ownedLive(snap: DocumentSnapshot, uid: string): ProjectRecord | null {
  const data = snap.data();
  if (data === undefined || data.ownerId !== uid || data.deletedAt !== null) return null;
  return toRecord(snap.id, data);
}

function toRecord(id: string, data: DocumentData): ProjectRecord {
  return {
    id,
    name: String(data.name),
    description: String(data.description ?? ""),
    locationId: String(data.locationId),
    passVersion: Number(data.passVersion),
    latestSnapshotId: typeof data.latestSnapshotId === "string" ? data.latestSnapshotId : null,
    manifestFunctions: Array.isArray(data.manifestFunctions) ? data.manifestFunctions.map(String) : null,
    hasUnsnapshottedEdits: data.hasUnsnapshottedEdits === true,
    schemaVersion: Number(data.schemaVersion),
    createdAtMs: millis(data.createdAt),
    updatedAtMs: millis(data.updatedAt),
  };
}

function millis(value: unknown): number {
  if (!(value instanceof Timestamp)) throw new Error("project timestamp is missing");
  return value.toMillis();
}

/** `db` is a getter so firebase-admin initialises on first use, not at import. */
export function firestoreProjectsRepo(db: () => Firestore): ProjectsRepo {
  const projects = () => db().collection("projects");

  return {
    async create(input, nowMs) {
      const locationRef = db().collection("users").doc(input.uid).collection("locations").doc(input.locationId);
      const ref = projects().doc();
      return db().runTransaction(async (tx) => {
        // The read pins the location: a disconnect committed before this
        // transaction is seen; one racing with it makes Firestore retry it.
        const location = await tx.get(locationRef);
        if (location.get("status") !== "connected") return LOCATION_NOT_CONNECTED;
        const now = Timestamp.fromMillis(nowMs);
        const doc = {
          ownerId: input.uid,
          name: input.name,
          description: input.description,
          locationId: input.locationId,
          deletedAt: null,
          passVersion: INITIAL_PASS_VERSION,
          latestSnapshotId: null,
          manifestFunctions: null,
          hasUnsnapshottedEdits: false,
          schemaVersion: PROJECT_SCHEMA_VERSION,
          createdAt: now,
          updatedAt: now,
        };
        // create(), not set(): a (practically impossible) ID collision fails instead of overwriting.
        tx.create(ref, doc);
        return toRecord(ref.id, doc);
      });
    },

    async list(uid, limit) {
      // Needs the composite index (ownerId, deletedAt, createdAt desc) when deployed.
      const snap = await projects()
        .where("ownerId", "==", uid)
        .where("deletedAt", "==", null)
        .orderBy("createdAt", "desc")
        .limit(limit)
        .get();
      return snap.docs.map((d) => toRecord(d.id, d.data()));
    },

    async get(uid, id) {
      return ownedLive(await projects().doc(id).get(), uid);
    },

    async update(uid, id, changes, nowMs) {
      const ref = projects().doc(id);
      // Read, check and write in one transaction, so a concurrent delete
      // cannot be overwritten (or a deleted project renamed).
      return db().runTransaction(async (tx) => {
        const current = ownedLive(await tx.get(ref), uid);
        if (current === null) return null;
        const patch: ProjectChanges = {};
        if (changes.name !== undefined) patch.name = changes.name;
        if (changes.description !== undefined) patch.description = changes.description;
        tx.update(ref, { ...patch, updatedAt: Timestamp.fromMillis(nowMs) });
        return { ...current, ...patch, updatedAtMs: nowMs };
      });
    },

    async softDelete(uid, id, nowMs) {
      const ref = projects().doc(id);
      return db().runTransaction(async (tx) => {
        if (ownedLive(await tx.get(ref), uid) === null) return false;
        const now = Timestamp.fromMillis(nowMs);
        tx.update(ref, { deletedAt: now, updatedAt: now });
        return true;
      });
    },
  };
}
