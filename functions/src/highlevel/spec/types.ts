// Shape of one HighLevel operation the gateway may call (D15a). Each entry is
// copied from HighLevel's API reference (its `docsUrl`), and is the single
// place that says how an app's params become a HighLevel request.

/** JSON Schema for an app's params; compiled by Ajv (strict) in ./index.ts. */
export type JsonSchema = Record<string, unknown>;

export type HttpMethod = "GET" | "POST";

/** Where one app param goes in the HighLevel request. */
export type ParamTarget = "path" | "query" | "body";

/**
 * How the gateway walks pages. The app only ever sees an opaque `cursor`
 * param and a `nextCursor` string; the client encodes HighLevel's own token
 * into it (see ../apiClient.ts).
 * - `none`: one response holds everything; `nextCursor` is always null.
 * - `searchAfter`: each item carries a `searchAfter` array; the last item's
 *   array is sent back in the body as `searchAfter` (contacts search).
 * - `startAfterDate`: the last item's sort value (a millisecond timestamp) is
 *   sent back as the `startAfterDate` query param (conversations search).
 * - `lastMessageId`: the response carries `lastMessageId` and `nextPage`
 *   beside the items; the ID is sent back as the `lastMessageId` query param.
 *
 * `limitParam` names the app param holding the page size; a page holding
 * fewer items than that is the last one.
 */
export type Pagination =
  | { style: "none" }
  | { style: "searchAfter"; limitParam: string }
  | { style: "startAfterDate"; limitParam: string }
  | { style: "lastMessageId" };

/** Only reads for now; writes and their safeguards come later (D4). */
export type OperationRisk = "read";

interface OperationBase {
  resource: string;
  operation: string;
  /** Reads only for now. The retry runner refuses to retry anything else. */
  risk: OperationRisk;
  method: HttpMethod;
  /** HighLevel path, with `{param}` placeholders filled from path params. */
  path: string;
  /** HighLevel `Version` header, pinned per operation from its reference page. */
  version: string;
  /** OAuth scope the connection must hold; one of DEFAULTS.highLevel.scopes. */
  scope: string;
  /** Where the gateway puts the pass's locationId; the app never sends it. */
  locationId: "query" | "body" | "none";
  /**
   * JSON Schema of what the app may send: `type: object`,
   * `additionalProperties: false`, never a `locationId` property.
   */
  params: JsonSchema;
  /** Target of every param except `cursor` (which pagination handles). */
  paramsIn: Record<string, ParamTarget>;
  /** Values sent when the app leaves a param out (e.g. a required page size). */
  defaults?: Record<string, string | number | boolean>;
  /** HighLevel API reference page. */
  docsUrl: string;
  /**
   * Key fields of each returned item (the record itself for `get`), copied
   * from the response schema on `docsUrl`. Only fields the docs show; a
   * subset, not the whole schema. Quoted in the prompt's API reference so the
   * model uses HighLevel's real field names instead of guessing.
   */
  responseFields?: string[];
}

export interface ListOperationSpec extends OperationBase {
  kind: "list";
  /** Path of the items array in HighLevel's JSON response, e.g. ["contacts"]. */
  itemsPath: string[];
  pagination: Pagination;
}

export interface GetOperationSpec extends OperationBase {
  kind: "get";
  /** Path of the single item in HighLevel's JSON response, e.g. ["contact"]. */
  itemPath: string[];
}

export type OperationSpec = ListOperationSpec | GetOperationSpec;

// Contract values shared by the spec entries. They are part of what a
// generated app is written against (the same for every deployment), so they
// live with the spec, not in the runtime configuration.

/** Largest page an app may ask for (HighLevel allows up to 500 on contacts search). */
export const MAX_PAGE_SIZE = 100;
/** Page size sent when the app gives none (HighLevel's own default where it has one). */
export const DEFAULT_PAGE_SIZE = 20;
/** Longest free-text search an app may send, where HighLevel documents no limit. */
export const MAX_SEARCH_TEXT_LENGTH = 200;
/** Longest opaque cursor accepted from an app. */
export const MAX_CURSOR_LENGTH = 1024;

/**
 * A HighLevel record ID (contact, conversation, calendar, user, group).
 * HighLevel's examples are 20 alphanumerics (e.g. `ocQHyuzHvysMo5N5VsXc`);
 * the pattern allows `_` and `-` and up to 64 characters to stay safe for
 * recurring-event instance IDs, and keeps `/`, `.` and `%` out of paths.
 */
export const ID_SCHEMA = { type: "string", pattern: "^[A-Za-z0-9_-]{1,64}$" } as const;

/** The opaque cursor an app sends back unchanged (base64url, see ../apiClient.ts). */
export const CURSOR_SCHEMA = {
  type: "string",
  minLength: 1,
  maxLength: MAX_CURSOR_LENGTH,
  pattern: "^[A-Za-z0-9_-]+$",
} as const;

export const PAGE_SIZE_SCHEMA = { type: "integer", minimum: 1, maximum: MAX_PAGE_SIZE } as const;
