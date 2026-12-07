// Registry of the HighLevel operations the gateway may call (D15a), with one
// Ajv validator per operation compiled once at module load. A schema that
// Ajv's strict mode rejects fails here, at startup, not on a request.
import { Ajv, type ErrorObject, type ValidateFunction } from "ajv";

import { calendarsOperations } from "./calendars.js";
import { contactsOperations } from "./contacts.js";
import { conversationsOperations } from "./conversations.js";
import type { OperationSpec } from "./types.js";

export type * from "./types.js";

/** One invalid value, in the API's FieldError shape (JSON-pointer path). */
export interface ParamError {
  path: string;
  message: string;
}

/** Every operation, in a stable order. */
export const OPERATIONS: readonly OperationSpec[] = [
  ...contactsOperations,
  ...conversationsOperations,
  ...calendarsOperations,
];

/** `"resource.operation"`, the name used in passes, logs and the manifest. */
export function functionName(op: Pick<OperationSpec, "resource" | "operation">): string {
  return `${op.resource}.${op.operation}`;
}

const byName = new Map<string, OperationSpec>();
for (const op of OPERATIONS) {
  const name = functionName(op);
  if (byName.has(name)) throw new Error(`duplicate HighLevel operation ${name}`);
  byName.set(name, op);
}

/** Sorted names of every read operation (the pass's allowed list before a manifest exists). */
export const READ_FUNCTIONS: readonly string[] = OPERATIONS.filter((op) => op.risk === "read")
  .map(functionName)
  .sort();

/** The operation, or undefined when the resource or operation is unknown. */
export function getOperation(resource: string, operation: string): OperationSpec | undefined {
  return byName.get(`${resource}.${operation}`);
}

// Report every bad field at once. Ajv warns about allErrors with untrusted
// schemas; these are our own, and request bodies are size-capped.
const ajv = new Ajv({ allErrors: true, strict: true });

const validators = new Map<OperationSpec, ValidateFunction>();
for (const op of OPERATIONS) {
  validators.set(op, ajv.compile(op.params));
}

/** Field errors for the app's params against the operation's schema; empty when valid. */
export function validateParams(op: OperationSpec, params: unknown): ParamError[] {
  const validate = validators.get(op);
  if (validate === undefined) throw new Error(`no validator for ${functionName(op)}`);
  return validate(params) ? [] : toParamErrors(validate.errors ?? []);
}

/**
 * Ajv errors as FieldErrors. A missing or extra property is reported at the
 * property's own path (`/contactId`, `/locationId`), not at its parent's.
 */
export function toParamErrors(errors: readonly ErrorObject[]): ParamError[] {
  return errors.map((e) => {
    let path = e.instancePath;
    if (e.keyword === "required") path += `/${String(e.params.missingProperty)}`;
    if (e.keyword === "additionalProperties") path += `/${String(e.params.additionalProperty)}`;
    return { path: path === "" ? "/" : path, message: e.message ?? "is invalid" };
  });
}
