// Hand saves of project files (S7 AC2). No HTTP here (routes.ts maps the
// results to statuses and problems).
//
// Only path, server-owned, size and lock checks run: a hand save is not run
// through the generation validator and does not recompute the manifest
// (spec small call c). Only existing files can be saved (small call b).
//
// Logging: one "files" line per save, with requestId, uid, projectId, path,
// size and outcome. Never the content: user code.
import type { GenerationConfig } from "../config.js";
import type { components } from "../generated/api.js";
import { RESERVED_PATHS, SERVER_OWNED_PATHS } from "../generation/validator.js";
import type { Logger } from "../lib/logger.js";
import { normalisePath } from "../lib/paths.js";
import type { FieldError } from "../lib/problem.js";
import { utf8Bytes, type FilesRepo } from "./repo.js";

export type FileSave = components["schemas"]["FileSave"];
export type FileSaved = components["schemas"]["FileSaved"];

export interface FilesDeps {
  repo: FilesRepo;
}

export interface FilesContext {
  deps: FilesDeps;
  /** The generation caps (GENERATION_MAX_FILE_BYTES, GENERATION_MAX_PROJECT_BYTES). */
  limits: Pick<GenerationConfig, "maxFileBytes" | "maxProjectBytes">;
  logger: Logger;
}

export type SaveOutcome =
  | { ok: true; file: FileSaved }
  | { ok: false; kind: "invalid"; errors: FieldError[] }
  | { ok: false; kind: "project-not-found" | "file-not-found" | "generation-in-progress" };

function pathError(input: string): { path: string | null; error: FieldError | null } {
  const result = normalisePath(input);
  if (!result.ok) return { path: null, error: { path: "/path", message: result.reason } };
  if (SERVER_OWNED_PATHS.includes(result.path)) {
    return { path: result.path, error: { path: "/path", message: "is written by Genesis and cannot be edited" } };
  }
  if (RESERVED_PATHS.includes(result.path)) {
    return { path: result.path, error: { path: "/path", message: "is provided by the preview and cannot be saved" } };
  }
  return { path: result.path, error: null };
}

export async function saveFile(
  ctx: FilesContext,
  uid: string,
  projectId: string,
  body: FileSave,
  requestId: string,
): Promise<SaveOutcome> {
  const size = utf8Bytes(body.content);
  const { path, error } = pathError(body.path);
  const errors: FieldError[] = error ? [error] : [];
  if (size > ctx.limits.maxFileBytes) {
    errors.push({ path: "/content", message: `must be at most ${ctx.limits.maxFileBytes} bytes (UTF-8); it is ${size}` });
  }
  // A path that fails the rules is not logged: it is arbitrary caller input.
  const base = { requestId, step: "save", uid, projectId, path, size };

  if (path === null || errors.length > 0) {
    ctx.logger.warn("files", { ...base, outcome: "invalid", fields: errors.map((e) => e.path) });
    return { ok: false, kind: "invalid", errors };
  }

  const result = await ctx.deps.repo.saveFile({
    uid,
    projectId,
    path,
    content: body.content,
    maxProjectBytes: ctx.limits.maxProjectBytes,
  });
  if (result.ok) {
    ctx.logger.info("files", { ...base, outcome: "saved" });
    return {
      ok: true,
      file: { path: result.file.path, size: result.file.size, updatedAt: new Date(result.file.updatedAtMs).toISOString() },
    };
  }
  ctx.logger.warn("files", { ...base, outcome: result.kind });
  if (result.kind === "project-too-large") {
    const message = `would take the project to ${result.totalBytes} bytes (UTF-8); the limit is ${ctx.limits.maxProjectBytes}`;
    return { ok: false, kind: "invalid", errors: [{ path: "/content", message }] };
  }
  return { ok: false, kind: result.kind };
}
