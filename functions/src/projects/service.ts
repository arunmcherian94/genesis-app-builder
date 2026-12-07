// Projects (S4): create, list, get, rename, soft delete. No HTTP here
// (routes.ts maps the results to statuses and problems).
//
// Logging: one "projects" line per write, with requestId, uid, projectId
// (and locationId on create). Never the name or description: user content.
import type { components } from "../generated/api.js";
import type { Logger } from "../lib/logger.js";
import { LOCATION_NOT_CONNECTED, type ProjectChanges, type ProjectRecord, type ProjectsRepo } from "./repo.js";

export type Project = components["schemas"]["Project"];
export type ProjectCreate = components["schemas"]["ProjectCreate"];
export type ProjectUpdate = components["schemas"]["ProjectUpdate"];

export interface ProjectsDeps {
  repo: ProjectsRepo;
  /** Clock, epoch ms; tests pin it. */
  now?: () => number;
}

export interface ProjectsContext {
  deps: ProjectsDeps;
  /** Most projects list() returns (PROJECTS_LIST_LIMIT). */
  listLimit: number;
  logger: Logger;
}

/** What the API returns: ISO timestamps, no ownerId or deletedAt. */
export function toProject(record: ProjectRecord): Project {
  return {
    id: record.id,
    name: record.name,
    description: record.description,
    locationId: record.locationId,
    passVersion: record.passVersion,
    latestSnapshotId: record.latestSnapshotId,
    schemaVersion: record.schemaVersion,
    createdAt: new Date(record.createdAtMs).toISOString(),
    updatedAt: new Date(record.updatedAtMs).toISOString(),
  };
}

function nowOf(deps: ProjectsDeps): number {
  return (deps.now ?? Date.now)();
}

export type CreateOutcome = { ok: true; project: Project } | { ok: false; kind: typeof LOCATION_NOT_CONNECTED };

/**
 * Creates a project bound to one of the caller's connected sub-accounts.
 * The spec validator has already checked the body; the name is trimmed here
 * (its pattern guarantees something is left).
 */
export async function createProject(
  ctx: ProjectsContext,
  uid: string,
  body: ProjectCreate,
  requestId: string,
): Promise<CreateOutcome> {
  const { locationId } = body;
  const created = await ctx.deps.repo.create(
    { uid, name: body.name.trim(), description: body.description ?? "", locationId },
    nowOf(ctx.deps),
  );
  const base = { requestId, step: "create", uid, locationId };
  if (created === LOCATION_NOT_CONNECTED) {
    ctx.logger.warn("projects", { ...base, outcome: LOCATION_NOT_CONNECTED });
    return { ok: false, kind: LOCATION_NOT_CONNECTED };
  }
  ctx.logger.info("projects", { ...base, outcome: "created", projectId: created.id });
  return { ok: true, project: toProject(created) };
}

export async function listProjects(ctx: ProjectsContext, uid: string): Promise<Project[]> {
  const records = await ctx.deps.repo.list(uid, ctx.listLimit);
  return records.map(toProject);
}

/** Null when the project is missing, someone else's or deleted (all the same to the caller). */
export async function getProject(ctx: ProjectsContext, uid: string, projectId: string): Promise<Project | null> {
  const record = await ctx.deps.repo.get(uid, projectId);
  return record === null ? null : toProject(record);
}

/** Changes only the given fields (name trimmed); null as for getProject. */
export async function updateProject(
  ctx: ProjectsContext,
  uid: string,
  projectId: string,
  body: ProjectUpdate,
  requestId: string,
): Promise<Project | null> {
  const changes: ProjectChanges = {};
  if (body.name !== undefined) changes.name = body.name.trim();
  if (body.description !== undefined) changes.description = body.description;
  const updated = await ctx.deps.repo.update(uid, projectId, changes, nowOf(ctx.deps));
  ctx.logger.info("projects", {
    requestId,
    step: "update",
    uid,
    projectId,
    outcome: updated === null ? "not_found" : "updated",
    fields: Object.keys(changes),
  });
  return updated === null ? null : toProject(updated);
}

/** Soft delete; false as for getProject (so a second delete is a 404, S4 note b). */
export async function deleteProject(
  ctx: ProjectsContext,
  uid: string,
  projectId: string,
  requestId: string,
): Promise<boolean> {
  const deleted = await ctx.deps.repo.softDelete(uid, projectId, nowOf(ctx.deps));
  ctx.logger.info("projects", {
    requestId,
    step: "delete",
    uid,
    projectId,
    outcome: deleted ? "deleted" : "not_found",
  });
  return deleted;
}
