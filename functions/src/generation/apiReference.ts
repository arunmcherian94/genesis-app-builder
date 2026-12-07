// The compact HighLevel API reference that goes into the system prompt (S6
// AC4), built from the spec files so the prompt can never drift from what
// the gateway allows. Deterministic: same OPERATIONS, same text.
import { functionName, OPERATIONS, type OperationSpec } from "../highlevel/spec/index.js";
import {
  exactlyOneOf,
  HIGHLEVEL_MODULE_PATH,
  paramsOf,
  paramsOptional,
  paramsTypeName,
  returnType,
} from "./highlevelModule.js";

function signature(op: OperationSpec): string {
  const params = paramsOf(op)
    .map((p) => `${p.name}${p.required ? "" : "?"}: ${p.type}`)
    .join("; ");
  const arg = params === "" ? "params?: {}" : `params${paramsOptional(op) ? "?" : ""}: { ${params} }`;
  return `${functionName(op)}(${arg}): Promise<${returnType(op)}>`;
}

function entry(op: OperationSpec): string {
  const lines = [`### ${functionName(op)}`, signature(op)];
  const params = paramsOf(op);
  if (params.length === 0) lines.push("Params: none.");
  else {
    lines.push(`Params (${paramsTypeName(op)}):`);
    for (const p of params) {
      const notes = p.notes.length > 0 ? `, ${p.notes.join(", ")}` : "";
      lines.push(`- ${p.name}: ${p.type}, ${p.required ? "required" : "optional"}${notes}`);
    }
  }
  const one = exactlyOneOf(op.params);
  if (one !== null) lines.push(`Give exactly one of: ${one.join(", ")}.`);
  if (op.kind === "list") {
    const paged = op.pagination.style !== "none";
    lines.push(
      paged
        ? "Returns { items, nextCursor }. Load more: call again with the same params plus cursor: nextCursor, append the items; hide the button when nextCursor is null."
        : "Returns { items, nextCursor }; everything comes in one page (nextCursor is always null).",
    );
  } else {
    lines.push("Returns the record itself.");
  }
  if (op.responseFields !== undefined && op.responseFields.length > 0) {
    const what = op.kind === "list" ? "Each item has" : "The record has";
    lines.push(`${what}: ${op.responseFields.join(", ")}.`);
  }
  return lines.join("\n");
}

/** The API reference text for the system prompt. */
export function apiReference(ops: readonly OperationSpec[] = OPERATIONS): string {
  const resources = [...new Set(ops.map((op) => op.resource))];
  const intro = [
    "## HighLevel API",
    `The only way to reach HighLevel is the module ${HIGHLEVEL_MODULE_PATH}, which Genesis writes: never write that file, never call fetch or any URL yourself.`,
    `Import its resources with a relative path, e.g. \`import { ${resources.join(", ")} } from "./lib/highlevel"\` from src/App.vue or \`"../lib/highlevel"\` from src/components/.`,
    "Call them as resource.function(params), e.g. contacts.search({ query }). Every function returns a Promise.",
    "Records are plain objects with HighLevel's own field names (type HighLevelRecord); read fields defensively, they may be missing.",
    "On failure a function throws HighLevelError { status, title, detail, retryAfterSeconds }: show detail to the user.",
    "The sub-account is fixed by Genesis: never pass a locationId, never ask the user for API keys or tokens.",
  ].join("\n");
  return `${[intro, ...ops.map(entry)].join("\n\n")}\n`;
}
