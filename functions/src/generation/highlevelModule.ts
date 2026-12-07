// Generates `src/lib/highlevel.ts`, the fixed module through which a
// generated app reaches HighLevel (S6 AC11). The server writes it on every
// save (spec small call c); the model never does. The output is a pure
// function of OPERATIONS and the options: same input, same text.
//
// Runtime handoff (plan open question 5): the module imports `runtime` from
// `./genesisRuntime`, a file the host writes into the preview (S8) and that
// is never saved with the project. Its contract:
//
//   // src/lib/genesisRuntime.ts
//   export const runtime: GenesisRuntime = { apiBase, pass, locationId };
//
//   interface GenesisRuntime {
//     apiBase: string;     // Genesis API origin, no trailing slash
//     pass: string;        // preview pass from POST /v1/projects/{id}/preview-pass
//     locationId: string;  // the project's sub-account (display only; the gateway
//                          // takes the sub-account from the pass)
//   }
//
// Generated code calls one function per operation, grouped by resource:
//   import { contacts, calendars } from "../lib/highlevel";
//   const page = await contacts.search({ query: "tom" });  // { items, nextCursor }
//   const contact = await contacts.get({ contactId });      // the record
// Each call is `POST {apiBase}/v1/gateway/{resource}/{operation}` with
// `Authorization: Bearer {pass}` and the params as the JSON body: exactly
// what the gateway (S5) expects. The gateway already answers `{items,
// nextCursor}` for lists and `{item}` for gets; the module unwraps `item`.
import { functionName, OPERATIONS, type JsonSchema, type OperationSpec } from "../highlevel/spec/index.js";

/** Where the module lives in a project. Server-owned. */
export const HIGHLEVEL_MODULE_PATH = "src/lib/highlevel.ts";

/** The host-written runtime config (S8). Reserved: never saved, never written by the model. */
export const RUNTIME_MODULE_PATH = "src/lib/genesisRuntime.ts";

/** Names the module exports besides the resources (the manifest scan ignores them). */
export const HIGHLEVEL_HELPER_EXPORTS = ["HighLevelError", "Page", "HighLevelRecord"] as const;

export interface HighLevelModuleOptions {
  /**
   * Browser-side timeout of one gateway call, in milliseconds. The caller
   * derives it from configuration (it should exceed the gateway's own
   * deadline, so the gateway's problem answer arrives first).
   */
  requestTimeoutMs: number;
}

/** Resources in OPERATIONS order, each with its operations. */
export function operationsByResource(ops: readonly OperationSpec[] = OPERATIONS): Map<string, OperationSpec[]> {
  const groups = new Map<string, OperationSpec[]>();
  for (const op of ops) {
    const list = groups.get(op.resource) ?? [];
    list.push(op);
    groups.set(op.resource, list);
  }
  return groups;
}

function capitalise(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/** `contacts.search` → `ContactsSearchParams`. */
export function paramsTypeName(op: OperationSpec): string {
  return `${capitalise(op.resource)}${capitalise(op.operation)}Params`;
}

export interface ParamInfo {
  name: string;
  /** TypeScript type: `string`, `number`, `boolean`, a literal union or `unknown`. */
  type: string;
  required: boolean;
  /** Constraints in words (e.g. "1–100", "max 75 chars", "default 20"); empty when none. */
  notes: string[];
}

function tsType(schema: Record<string, unknown>): string {
  if (Array.isArray(schema.enum)) return schema.enum.map((v) => JSON.stringify(v)).join(" | ");
  switch (schema.type) {
    case "string":
      return "string";
    case "integer":
    case "number":
      return "number";
    case "boolean":
      return "boolean";
    default:
      return "unknown";
  }
}

/** The operation's params, from its JSON Schema, in schema order. */
export function paramsOf(op: OperationSpec): ParamInfo[] {
  const properties = (op.params.properties ?? {}) as Record<string, Record<string, unknown>>;
  const required = new Set((op.params.required ?? []) as string[]);
  return Object.entries(properties).map(([name, schema]) => {
    const notes: string[] = [];
    if (typeof schema.description === "string") notes.push(schema.description);
    if (schema.type === "integer") notes.push("integer");
    if (typeof schema.minimum === "number" && typeof schema.maximum === "number") {
      notes.push(`${schema.minimum}–${schema.maximum}`);
    } else if (typeof schema.minimum === "number") notes.push(`≥ ${schema.minimum}`);
    if (typeof schema.maxLength === "number") notes.push(`max ${schema.maxLength} chars`);
    const fallback = op.defaults?.[name];
    if (fallback !== undefined) notes.push(`default ${String(fallback)}`);
    if (name === "cursor") notes.push("the nextCursor of the previous page");
    return { name, type: tsType(schema), required: required.has(name), notes };
  });
}

/** "exactly one of a, b, c" for a schema whose `oneOf` branches each require one name; else null. */
export function exactlyOneOf(schema: JsonSchema): string[] | null {
  if (!Array.isArray(schema.oneOf)) return null;
  const names: string[] = [];
  for (const branch of schema.oneOf as Record<string, unknown>[]) {
    const req = branch.required;
    if (!Array.isArray(req) || req.length !== 1) return null;
    names.push(String(req[0]));
  }
  return names;
}

/** True when every param is optional, so the function may be called with no argument. */
export function paramsOptional(op: OperationSpec): boolean {
  return paramsOf(op).every((p) => !p.required) && exactlyOneOf(op.params) === null;
}

/** The return type in the module's terms. */
export function returnType(op: OperationSpec): string {
  return op.kind === "list" ? "Page<HighLevelRecord>" : "HighLevelRecord";
}

function paramsInterface(op: OperationSpec): string {
  const lines = [`/** Params of ${functionName(op)}. */`, `export interface ${paramsTypeName(op)} {`];
  for (const p of paramsOf(op)) {
    if (p.notes.length > 0) lines.push(`  /** ${p.notes.join("; ")} */`);
    lines.push(`  ${p.name}${p.required ? "" : "?"}: ${p.type};`);
  }
  lines.push("}");
  return lines.join("\n");
}

function functionSource(op: OperationSpec): string {
  const one = exactlyOneOf(op.params);
  const doc = [
    `${op.kind === "list" ? "A page of records: { items, nextCursor }." : "One record."} Scope: ${op.scope}.`,
    ...(one !== null ? [`Give exactly one of ${one.join(", ")}.`] : []),
  ];
  const arg = paramsOptional(op) ? `params: ${paramsTypeName(op)} = {}` : `params: ${paramsTypeName(op)}`;
  const body =
    op.kind === "list"
      ? `return (await call("${op.resource}", "${op.operation}", params)) as Page<HighLevelRecord>;`
      : `return ((await call("${op.resource}", "${op.operation}", params)) as { item: HighLevelRecord }).item;`;
  return [
    `  /** ${doc.join(" ")} */`,
    `  async ${op.operation}(${arg}): Promise<${returnType(op)}> {`,
    `    ${body}`,
    `  },`,
  ].join("\n");
}

const HEADER = `// Generated by Genesis from its HighLevel spec. Do not edit: Genesis rewrites
// this file on every generation. Every call goes through the Genesis gateway
// with the preview pass; HighLevel tokens never reach the browser.
import { runtime } from "./genesisRuntime";

/** A page of a list: pass \`nextCursor\` back as \`cursor\` for the next page; null on the last page. */
export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

/** A HighLevel record, with HighLevel's own field names. */
export type HighLevelRecord = Record<string, unknown>;

/** A failed call: the gateway's problem details (status 0 when the request never got an answer). */
export class HighLevelError extends Error {
  readonly status: number;
  readonly type: string;
  readonly title: string;
  readonly detail: string;
  readonly requestId: string | null;
  /** Seconds to wait before trying again, when the gateway said so. */
  readonly retryAfterSeconds: number | null;

  constructor(init: {
    status: number;
    type: string;
    title: string;
    detail: string;
    requestId: string | null;
    retryAfterSeconds: number | null;
  }) {
    super(init.detail || init.title);
    this.name = "HighLevelError";
    this.status = init.status;
    this.type = init.type;
    this.title = init.title;
    this.detail = init.detail;
    this.requestId = init.requestId;
    this.retryAfterSeconds = init.retryAfterSeconds;
  }
}`;

function callSource(timeoutMs: number): string {
  return `const REQUEST_TIMEOUT_MS = ${timeoutMs};

async function call(resource: string, operation: string, params: object): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(\`\${runtime.apiBase}/v1/gateway/\${resource}/\${operation}\`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: \`Bearer \${runtime.pass}\` },
      body: JSON.stringify(params),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch {
    throw new HighLevelError({
      status: 0,
      type: "network-error",
      title: "Network error",
      detail: "Could not reach Genesis. Check the connection and try again.",
      requestId: null,
      retryAfterSeconds: null,
    });
  }
  if (!response.ok) {
    const problem = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    const retryAfter = Number(response.headers.get("Retry-After"));
    throw new HighLevelError({
      status: response.status,
      type: typeof problem.type === "string" ? problem.type : "about:blank",
      title: typeof problem.title === "string" ? problem.title : response.statusText,
      detail: typeof problem.detail === "string" ? problem.detail : "",
      requestId: typeof problem.requestId === "string" ? problem.requestId : null,
      retryAfterSeconds: Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : null,
    });
  }
  return response.json();
}`;
}

/** The TypeScript source of `src/lib/highlevel.ts`. Deterministic. */
export function highlevelModuleSource(
  options: HighLevelModuleOptions,
  ops: readonly OperationSpec[] = OPERATIONS,
): string {
  if (!Number.isInteger(options.requestTimeoutMs) || options.requestTimeoutMs <= 0) {
    throw new Error("requestTimeoutMs must be a positive integer");
  }
  const parts = [HEADER, callSource(options.requestTimeoutMs)];
  for (const op of ops) parts.push(paramsInterface(op));
  for (const [resource, list] of operationsByResource(ops)) {
    parts.push(`export const ${resource} = {\n${list.map(functionSource).join("\n")}\n};`);
  }
  return `${parts.join("\n\n")}\n`;
}
