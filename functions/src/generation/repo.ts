// Firestore access for generation runs (S6 AC3, AC9, AC10). The only module
// of the workflow that touches Firestore, so service.ts can be tested with a
// fake repo.
//
// Children of projects/{projectId}, browser-read by the owner (each carries
// ownerId and schemaVersion):
//   generations/{id}   the run record: status, stage, plan, progress, result, usage
//   messages/{id}      the chat: the user's prompt and the assistant's answer
//
// Server-only documents (no rule, so the catch-all denies the browser):
//   locks/{uid}                         { generationId, projectId, expiresAt, createdAt }
//   quotas/gen_{uid}_{yyyy-mm-dd UTC}   { count }   generations started that day
//   spend/{yyyy-mm-dd UTC}              { usd }     estimated USD, all users
//
// Days are UTC days (spec small call a), so every limit resets at 00:00 UTC.
import { Timestamp, type DocumentData, type Firestore } from "firebase-admin/firestore";

import type { components } from "../generated/api.js";
import { encodePath, MANIFEST_PATH, normalisePath } from "../lib/paths.js";
import { firestoreProjectsRepo, type ProjectRecord } from "../projects/repo.js";
import type { BudgetSnapshot } from "./budget.js";
import { HIGHLEVEL_MODULE_PATH, highlevelModuleSource } from "./highlevelModule.js";
import { buildManifest, manifestJson } from "./manifest.js";
import type { HistoryMessage } from "./prompt.js";
import { RESERVED_PATHS, SERVER_OWNED_PATHS } from "./validator.js";

/** Schema version of the browser-read documents this module writes (additive changes only). */
export const GENERATION_SCHEMA_VERSION = 1;

export const LOCKS_COLLECTION = "locks";
export const QUOTAS_COLLECTION = "quotas";
export const SPEND_COLLECTION = "spend";

const MS_PER_SECOND = 1000;
const MS_PER_DAY = 24 * 60 * 60 * MS_PER_SECOND;

/** The UTC day of `nowMs`, as `yyyy-mm-dd`. */
export function utcDayKey(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

/** Seconds until the next 00:00 UTC, rounded up, at least 1 (a `Retry-After` value). */
export function secondsToNextUtcMidnight(nowMs: number): number {
  const nextMidnightMs = (Math.floor(nowMs / MS_PER_DAY) + 1) * MS_PER_DAY;
  return Math.max(1, Math.ceil((nextMidnightMs - nowMs) / MS_PER_SECOND));
}

/** The document ID of a user's generation count for the UTC day of `nowMs`. */
export function quotaDocId(uid: string, nowMs: number): string {
  return `gen_${uid}_${utcDayKey(nowMs)}`;
}

export interface ClaimLimits {
  /** Generations per user per UTC day (GENERATION_DAILY_LIMIT). */
  dailyLimit: number;
  /** Estimated USD per UTC day, all users together (GENERATION_DAILY_SPEND_CAP_USD). */
  dailySpendCapUsd: number;
  /** Lifetime of the lock (GENERATION_LOCK_TTL_SECONDS). */
  lockTtlSeconds: number;
}

export interface ClaimInput {
  uid: string;
  projectId: string;
  generationId: string;
  limits: ClaimLimits;
}

export type ClaimResult =
  | { ok: true }
  | { ok: false; kind: "generation-in-progress" }
  | { ok: false; kind: "rate-limited" | "spend-cap-reached"; retryAfterSeconds: number };

export type StageName = components["schemas"]["GenerationStageName"];
export type GenerationPlan = components["schemas"]["GenerationPlan"];
export type ChangedFile = components["schemas"]["ChangedFile"];
export type ValidationFailure = components["schemas"]["ValidationFailure"];

/** Statuses while the run is going. */
export type ActiveStatus = "generating" | "validating" | "repairing" | "saving";
/** How a run ends (`cancelled` is reserved for Stop, out of scope). */
export type FinalStatus = "completed" | "partial" | "failed" | "refused";

/** Who last wrote a project file: a run, a hand save (S7) or a restore (S8). */
export type FileAuthor = "generation" | "user" | "restore";

/** A project file as stored at files/{encodePath(path)}. */
export interface StoredFile {
  path: string;
  content: string;
  updatedBy: FileAuthor;
}

/** What a run starts from. */
export interface RunContext {
  project: ProjectRecord;
  /** Every stored file (server-owned ones included), sorted by path. */
  files: StoredFile[];
  /** The latest chat messages, oldest first. */
  history: HistoryMessage[];
}

/** One LLM call in the run record's usage (D21). */
export interface CallUsage {
  step: "generate" | "repair";
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** Estimated, from the price table. */
  costUsd: number;
  durationMs: number;
  firstTokenMs: number | null;
  requestId: string | null;
  /** Present (true) when the output tokens were estimated from partial text, not reported. */
  estimated?: true;
}

export interface RunUsage {
  calls: CallUsage[];
  /** Sums over the calls. */
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
}

/** Format of a snapshot whose files are inline in the document. */
export const SNAPSHOT_FORMAT = "inline-v1";

/** Firestore's cap on writes in one batch or transaction. */
export const MAX_WRITES_PER_COMMIT = 500;

/**
 * Most content bytes in one snapshot document. Firestore caps a document at
 * 1 MiB (1,048,576 bytes); this leaves room for paths and field names. The
 * project cap (GENERATION_MAX_PROJECT_BYTES, ~150 KB) keeps real snapshots far below it.
 */
export const MAX_SNAPSHOT_CONTENT_BYTES = 1_000_000;

export interface SaveInput {
  uid: string;
  projectId: string;
  generationId: string;
  /** The files that passed validation, as the model wrote them. */
  files: { path: string; content: string }[];
  /** Paths the model deleted. */
  deletes: string[];
  /** The assistant's chat answer. */
  summary: string;
  /** Browser-side timeout of one gateway call, baked into src/lib/highlevel.ts. */
  requestTimeoutMs: number;
}

export interface SaveOutput {
  snapshotId: string;
  /** The snapshot of the hand edits taken first, or null when there were none. */
  manualSnapshotId: string | null;
  /** By path; server-owned files only when their content changed. */
  changedFiles: ChangedFile[];
  scopes: string[];
  manifestFunctions: string[];
  /** The project's new passVersion. */
  passVersion: number;
}

export type SaveErrorCode =
  | "nothing-to-save"
  | "invalid-path"
  | "server-owned-path"
  | "duplicate-path"
  | "too-many-writes"
  | "snapshot-too-large"
  | "project-not-found";

/** saveResult refused; nothing was written. */
export class SaveError extends Error {
  constructor(
    readonly code: SaveErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "SaveError";
  }
}

export const EMPTY_USAGE: RunUsage = { calls: [], inputTokens: 0, outputTokens: 0, costUsd: 0 };

/** The problem that ended a run, without the per-request fields. */
export interface RunError {
  type: string;
  title: string;
  detail: string;
}

export interface NewRun {
  uid: string;
  projectId: string;
  /** From `newGenerationId`, so the stream's `meta` event can go out first. */
  generationId: string;
  /** The prompt as cleaned by the gate; stored as the user's chat message. */
  prompt: string;
  promptVersion: string;
  models: { generate: string; repair: string };
  limits: BudgetSnapshot["limits"];
}

/**
 * Progress fields; only those given are written. Never file content: a
 * refresh mid-run shows stage, plan and files done, and the code appears
 * when the run ends (no rewriting a document of up to 150 KB every 2 s).
 */
export interface ProgressPatch {
  status?: ActiveStatus;
  stage?: StageName;
  plan?: GenerationPlan | null;
  filesDone?: string[];
  currentFile?: string | null;
  firstTokenAtMs?: number;
  usage?: RunUsage;
  budget?: BudgetSnapshot;
  flags?: string[];
}

interface FinishCommon {
  changedFiles: ChangedFile[];
  scopes: string[];
  failures: ValidationFailure[];
  flags: string[];
  snapshotId: string | null;
  error: RunError | null;
  summary: string | null;
  usage: RunUsage;
  budget: BudgetSnapshot;
  /** Whole run, start to end. */
  durationMs: number;
}

/**
 * How the run ended. A refused or failed run applied nothing, so finishRun
 * writes its chat answer (`message`: the refusal with an example prompt, or
 * the error). A completed or partial run's answer (the summary) is written
 * by saveResult, in the save batch.
 */
export type FinishResult = FinishCommon &
  ({ status: "completed" | "partial" } | { status: "refused" | "failed"; message: string });

export interface GenerationRepo {
  /**
   * Claims the user's run in one transaction over the lock, the day quota and
   * the day's spend. Checked in that order: a live lock (another run), the
   * quota reached, the spend cap reached. On success it writes the lock and
   * counts the run in the quota. A failed claim writes nothing, so it never
   * consumes quota. An expired lock (a run that died without releasing) is
   * taken over. The hourly token bucket is not here: the caller takes it
   * with the shared rate limiter.
   */
  claimRun(input: ClaimInput): Promise<ClaimResult>;
  /**
   * True when the user holds a live (unexpired) lock. A cheap read outside any
   * transaction, to refuse early before the hourly token is spent; claimRun
   * stays authoritative.
   */
  peekLock(uid: string): Promise<boolean>;
  /** Deletes the lock if it still belongs to `generationId`; false when it doesn't (or is gone). */
  releaseLock(uid: string, generationId: string): Promise<boolean>;
  /**
   * The project (owned and not deleted, else null: the S4 404), its files and
   * the latest chat messages (up to `historyLimit * HISTORY_FETCH_FACTOR`; the prompt
   * trims them to `historyLimit` after dropping errors). Call it before createRun, which
   * adds the current prompt to the chat.
   */
  loadContext(uid: string, projectId: string, historyLimit: number): Promise<RunContext | null>;
  /** A fresh auto ID under the project's generations. Writes nothing. */
  newGenerationId(projectId: string): string;
  /** Creates the run record (status generating, stage checking) and the user's chat message, in one batch. */
  createRun(run: NewRun): Promise<void>;
  /** Writes the given progress fields and updatedAt. */
  saveProgress(projectId: string, generationId: string, patch: ProgressPatch): Promise<void>;
  /** Writes the final status and result; for a refused or failed run also its chat answer, in one batch. */
  finishRun(uid: string, projectId: string, generationId: string, result: FinishResult): Promise<void>;
  /** Adds estimated USD to today's spend counter (UTC), in a transaction. Zero is a no-op. */
  addSpend(usd: number): Promise<void>;
  /**
   * Applies a run's files in ONE atomic commit (S6 AC9). A transaction, so
   * it reads the project and its files at commit time and the hand-edit
   * check, the manual snapshot and the changes all see the same state:
   *  1. if the project has unsnapshotted hand edits, a `manual` snapshot of the files as they are;
   *  2. the changed files and the deletes;
   *  3. the server-owned src/lib/highlevel.ts and app.manifest.json, rewritten;
   *  4. a `generation` snapshot of the whole resulting project;
   *  5. the project: latestSnapshotId, passVersion + 1, manifestFunctions, hasUnsnapshottedEdits false;
   *  6. the assistant's summary message.
   * Throws SaveError, writing nothing, when there is nothing to save, a path
   * is invalid, server-owned, reserved or repeated, the commit would be too
   * large, or the project is gone (deleted mid-run or not the caller's).
   */
  saveResult(input: SaveInput): Promise<SaveOutput>;
}

function finiteNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/** Epoch ms of a lock's expiry; a lock without one counts as expired. */
function lockExpiryMs(data: DocumentData | undefined): number {
  const expiresAt: unknown = data?.expiresAt;
  return expiresAt instanceof Timestamp ? expiresAt.toMillis() : 0;
}

/**
 * True when the user's lock (locks/{uid}) blocks a change to `projectId`: it
 * is held for this project and unexpired. A run in another project does not
 * block, so hand saves (S7) and restores (S8) only wait for their own project.
 */
export function lockBlocks(data: DocumentData | undefined, projectId: string, nowMs: number): boolean {
  return data !== undefined && data.projectId === projectId && lockExpiryMs(data) > nowMs;
}

const FILE_AUTHORS: ReadonlySet<string> = new Set<FileAuthor>(["generation", "user", "restore"]);

/** A stored updatedBy value; an unknown one reads as "generation", the original author. */
function fileAuthor(value: unknown): FileAuthor {
  return typeof value === "string" && FILE_AUTHORS.has(value) ? (value as FileAuthor) : "generation";
}

const ROLES: ReadonlySet<string> = new Set<HistoryMessage["role"]>(["user", "assistant"]);
const KINDS: ReadonlySet<string> = new Set<HistoryMessage["kind"]>(["prompt", "summary", "refusal", "error"]);

/**
 * loadContext reads this many times the history limit. The prompt drops
 * `error` messages and keeps the last `limit` of the rest, so reading exactly
 * `limit` could leave it short after a run of failures.
 */
export const HISTORY_FETCH_FACTOR = 2;

/** A stored chat message as history, or null when malformed. */
function toHistory(data: DocumentData): HistoryMessage | null {
  const { role, kind, text } = data;
  if (typeof role !== "string" || !ROLES.has(role)) return null;
  if (typeof kind !== "string" || !KINDS.has(kind)) return null;
  if (typeof text !== "string") return null;
  return { role: role as HistoryMessage["role"], kind: kind as HistoryMessage["kind"], text };
}

function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

function byPath(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

const isServerOwnedOrReserved = (path: string) => SERVER_OWNED_PATHS.includes(path) || RESERVED_PATHS.includes(path);

/**
 * Checks the model's paths before anything is read or written: each goes
 * through the path function and must not be server-owned, reserved or listed
 * twice (a write and a delete of one path included). Returns them canonical.
 */
export function checkModelPaths(
  files: readonly { path: string; content: string }[],
  deletes: readonly string[],
): { files: { path: string; content: string }[]; deletes: string[] } {
  if (files.length === 0 && deletes.length === 0) throw new SaveError("nothing-to-save", "No files or deletes to save.");
  const seen = new Set<string>();
  const canonical = (raw: string): string => {
    const result = normalisePath(raw);
    if (!result.ok) throw new SaveError("invalid-path", `${raw}: ${result.reason}`);
    if (isServerOwnedOrReserved(result.path)) {
      throw new SaveError("server-owned-path", `${result.path} is written by Genesis, never by the model.`);
    }
    if (seen.has(result.path)) throw new SaveError("duplicate-path", `${result.path} is listed more than once.`);
    seen.add(result.path);
    return result.path;
  };
  return {
    files: files.map((f) => ({ path: canonical(f.path), content: f.content })),
    deletes: deletes.map(canonical),
  };
}

/** Snapshot files sorted by path, with their count and content bytes; throws when too large for one document. */
export function snapshotFiles(files: ReadonlyMap<string, string>) {
  const list = [...files.entries()].sort(([a], [b]) => byPath(a, b)).map(([path, content]) => ({ path, content }));
  const totalBytes = list.reduce((sum, f) => sum + utf8Bytes(f.content), 0);
  if (totalBytes > MAX_SNAPSHOT_CONTENT_BYTES) {
    throw new SaveError("snapshot-too-large", `A snapshot of ${totalBytes} bytes does not fit in one document.`);
  }
  return { files: list, fileCount: list.length, totalBytes };
}

/** `db` is a getter so firebase-admin initialises on first use, not at import. */
export function firestoreGenerationRepo(db: () => Firestore, now: () => Date = () => new Date()): GenerationRepo {
  const projects = firestoreProjectsRepo(db);
  const project = (projectId: string) => db().collection("projects").doc(projectId);
  const generation = (projectId: string, generationId: string) =>
    project(projectId).collection("generations").doc(generationId);
  const nowTs = () => Timestamp.fromDate(now());

  return {
    async claimRun({ uid, projectId, generationId, limits }) {
      const fs = db();
      const lockRef = fs.collection(LOCKS_COLLECTION).doc(uid);
      return fs.runTransaction(async (tx) => {
        // Read the clock inside the callback: a retried transaction decides afresh.
        const nowMs = now().getTime();
        const quotaRef = fs.collection(QUOTAS_COLLECTION).doc(quotaDocId(uid, nowMs));
        const spendRef = fs.collection(SPEND_COLLECTION).doc(utcDayKey(nowMs));
        const [lock, quota, spend] = await tx.getAll(lockRef, quotaRef, spendRef);

        if (lockExpiryMs(lock?.data()) > nowMs) return { ok: false, kind: "generation-in-progress" } as const;
        const count = finiteNumber(quota?.get("count"));
        if (count >= limits.dailyLimit) {
          return { ok: false, kind: "rate-limited", retryAfterSeconds: secondsToNextUtcMidnight(nowMs) } as const;
        }
        if (finiteNumber(spend?.get("usd")) >= limits.dailySpendCapUsd) {
          return { ok: false, kind: "spend-cap-reached", retryAfterSeconds: secondsToNextUtcMidnight(nowMs) } as const;
        }

        tx.set(lockRef, {
          generationId,
          projectId,
          expiresAt: Timestamp.fromMillis(nowMs + limits.lockTtlSeconds * MS_PER_SECOND),
          createdAt: Timestamp.fromMillis(nowMs),
        });
        tx.set(quotaRef, { count: count + 1 });
        return { ok: true } as const;
      });
    },

    async peekLock(uid) {
      const snap = await db().collection(LOCKS_COLLECTION).doc(uid).get();
      return lockExpiryMs(snap.data()) > now().getTime();
    },

    async releaseLock(uid, generationId) {
      const fs = db();
      const ref = fs.collection(LOCKS_COLLECTION).doc(uid);
      return fs.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        if (snap.get("generationId") !== generationId) return false;
        tx.delete(ref);
        return true;
      });
    },

    async loadContext(uid, projectId, historyLimit) {
      const record = await projects.get(uid, projectId);
      if (record === null) return null;
      const ref = project(projectId);
      const [filesSnap, messagesSnap] = await Promise.all([
        ref.collection("files").get(),
        // ownerId filter + createdAt desc: the same query (and index) as the browser's chat listener.
        ref.collection("messages").where("ownerId", "==", uid).orderBy("createdAt", "desc").limit(historyLimit * HISTORY_FETCH_FACTOR).get(),
      ]);
      const files = filesSnap.docs
        .map((d): StoredFile => {
          const data = d.data();
          return {
            path: String(data.path),
            content: String(data.content ?? ""),
            updatedBy: fileAuthor(data.updatedBy),
          };
        })
        .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
      const history = messagesSnap.docs
        .map((d) => toHistory(d.data()))
        .filter((m): m is HistoryMessage => m !== null)
        .reverse();
      return { project: record, files, history };
    },

    newGenerationId(projectId) {
      return project(projectId).collection("generations").doc().id;
    },

    async createRun(run) {
      const t = nowTs();
      const batch = db().batch();
      // create(), not set(): reusing a generation ID fails instead of overwriting a run.
      batch.create(generation(run.projectId, run.generationId), {
        ownerId: run.uid,
        status: "generating",
        stage: "checking",
        plan: null,
        filesDone: [],
        currentFile: null,
        changedFiles: [],
        scopes: [],
        failures: [],
        flags: [],
        snapshotId: null,
        error: null,
        summary: null,
        usage: EMPTY_USAGE,
        budget: { llmCalls: 0, costUsd: 0, limits: run.limits },
        promptVersion: run.promptVersion,
        models: run.models,
        startedAt: t,
        firstTokenAt: null,
        endedAt: null,
        durationMs: null,
        cancelRequested: false,
        createdAt: t,
        updatedAt: t,
        schemaVersion: GENERATION_SCHEMA_VERSION,
      });
      batch.create(project(run.projectId).collection("messages").doc(), {
        ownerId: run.uid,
        role: "user",
        kind: "prompt",
        text: run.prompt,
        generationId: run.generationId,
        createdAt: t,
        schemaVersion: GENERATION_SCHEMA_VERSION,
      });
      await batch.commit();
    },

    async saveProgress(projectId, generationId, patch) {
      const { firstTokenAtMs, ...fields } = patch;
      const update: DocumentData = { updatedAt: nowTs() };
      for (const [key, value] of Object.entries(fields)) if (value !== undefined) update[key] = value;
      if (firstTokenAtMs !== undefined) update.firstTokenAt = Timestamp.fromMillis(firstTokenAtMs);
      await generation(projectId, generationId).update(update);
    },

    async finishRun(uid, projectId, generationId, result) {
      const t = nowTs();
      const batch = db().batch();
      batch.update(generation(projectId, generationId), {
        status: result.status,
        currentFile: null,
        changedFiles: result.changedFiles,
        scopes: result.scopes,
        failures: result.failures,
        flags: result.flags,
        snapshotId: result.snapshotId,
        error: result.error,
        summary: result.summary,
        usage: result.usage,
        budget: result.budget,
        endedAt: t,
        durationMs: result.durationMs,
        updatedAt: t,
      });
      if (result.status === "refused" || result.status === "failed") {
        batch.create(project(projectId).collection("messages").doc(), {
          ownerId: uid,
          role: "assistant",
          kind: result.status === "refused" ? "refusal" : "error",
          text: result.message,
          generationId,
          createdAt: t,
          schemaVersion: GENERATION_SCHEMA_VERSION,
        });
      }
      await batch.commit();
    },

    async addSpend(usd) {
      if (!Number.isFinite(usd) || usd < 0) throw new Error("spend must be a finite, non-negative amount");
      if (usd === 0) return;
      const fs = db();
      await fs.runTransaction(async (tx) => {
        const ref = fs.collection(SPEND_COLLECTION).doc(utcDayKey(now().getTime()));
        const current = finiteNumber((await tx.get(ref)).get("usd"));
        tx.set(ref, { usd: current + usd });
      });
    },

    async saveResult(input) {
      const model = checkModelPaths(input.files, input.deletes);
      const highlevelSource = highlevelModuleSource({ requestTimeoutMs: input.requestTimeoutMs });
      const fs = db();
      const projectRef = project(input.projectId);
      const filesCol = projectRef.collection("files");

      return fs.runTransaction(async (tx) => {
        const [projectSnap, filesSnap] = await Promise.all([tx.get(projectRef), tx.get(filesCol)]);
        const data = projectSnap.data();
        if (data === undefined || data.ownerId !== input.uid || data.deletedAt !== null) {
          throw new SaveError("project-not-found", "The project is gone.");
        }
        const nowMs = now().getTime();
        const t = Timestamp.fromMillis(nowMs);

        // The project as stored (the reserved runtime file is never part of a project).
        const current = new Map<string, string>();
        for (const doc of filesSnap.docs) {
          const path = String(doc.get("path"));
          if (!RESERVED_PATHS.includes(path)) current.set(path, String(doc.get("content") ?? ""));
        }

        // The project after this run, with the server-owned files rebuilt from it.
        const next = new Map(current);
        for (const path of model.deletes) next.delete(path);
        for (const f of model.files) next.set(f.path, f.content);
        for (const path of SERVER_OWNED_PATHS) next.delete(path);
        next.set(HIGHLEVEL_MODULE_PATH, highlevelSource);
        const manifest = buildManifest(next);
        next.set(MANIFEST_PATH, manifestJson(manifest));

        const writes = new Map<string, string>();
        for (const f of model.files) writes.set(f.path, f.content);
        // Always rewritten, so a hand edit to them can never survive a generation.
        for (const path of SERVER_OWNED_PATHS) writes.set(path, next.get(path) ?? "");
        // Deleting a file that isn't there is a no-op: not written, not reported.
        const deletes = model.deletes.filter((path) => current.has(path));

        // Changes against the stored project; an unchanged rewrite is not a change.
        const changedFiles: ChangedFile[] = [];
        for (const [path, content] of writes) {
          const before = current.get(path);
          if (before === undefined) changedFiles.push({ path, change: "added" });
          else if (before !== content) changedFiles.push({ path, change: "modified" });
        }
        for (const path of deletes) changedFiles.push({ path, change: "deleted" });
        changedFiles.sort((a, b) => byPath(a.path, b.path));

        const manual = data.hasUnsnapshottedEdits === true && current.size > 0 ? snapshotFiles(current) : null;
        const snapshot = snapshotFiles(next);
        // Manual snapshot + files + deletes + generation snapshot + project + message.
        const writeCount = (manual ? 1 : 0) + writes.size + deletes.length + 3;
        if (writeCount > MAX_WRITES_PER_COMMIT) {
          throw new SaveError("too-many-writes", `${writeCount} writes exceed one commit's ${MAX_WRITES_PER_COMMIT}.`);
        }

        const snapshots = projectRef.collection("snapshots");
        const snapshotBase = {
          ownerId: input.uid,
          format: SNAPSHOT_FORMAT,
          restoredFrom: null,
          schemaVersion: GENERATION_SCHEMA_VERSION,
        };
        let manualSnapshotId: string | null = null;
        if (manual) {
          const ref = snapshots.doc();
          manualSnapshotId = ref.id;
          // One millisecond earlier, so a list by createdAt puts it before the generation snapshot.
          tx.create(ref, {
            ...snapshotBase,
            source: "manual",
            generationId: null,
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
            updatedBy: "generation",
            schemaVersion: GENERATION_SCHEMA_VERSION,
          });
        }
        for (const path of deletes) tx.delete(filesCol.doc(encodePath(path)));

        const snapshotRef = snapshots.doc();
        tx.create(snapshotRef, {
          ...snapshotBase,
          source: "generation",
          generationId: input.generationId,
          ...snapshot,
          createdAt: t,
        });

        const passVersion = Number(data.passVersion) + 1;
        tx.update(projectRef, {
          latestSnapshotId: snapshotRef.id,
          passVersion,
          manifestFunctions: manifest.functions,
          hasUnsnapshottedEdits: false,
          updatedAt: t,
        });

        tx.create(projectRef.collection("messages").doc(), {
          ownerId: input.uid,
          role: "assistant",
          kind: "summary",
          text: input.summary,
          generationId: input.generationId,
          createdAt: t,
          schemaVersion: GENERATION_SCHEMA_VERSION,
        });

        return {
          snapshotId: snapshotRef.id,
          manualSnapshotId,
          changedFiles,
          scopes: manifest.scopes,
          manifestFunctions: manifest.functions,
          passVersion,
        };
      });
    },
  };
}
