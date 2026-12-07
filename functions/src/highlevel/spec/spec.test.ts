import { Ajv } from "ajv";
import { describe, expect, it } from "vitest";

import { DEFAULTS } from "../../config.js";
import {
  functionName,
  getOperation,
  OPERATIONS,
  READ_FUNCTIONS,
  validateParams,
  type OperationSpec,
} from "./index.js";

/** Every object schema inside a schema (the root included). */
function objectSchemas(schema: unknown): Record<string, unknown>[] {
  if (typeof schema !== "object" || schema === null) return [];
  const node = schema as Record<string, unknown>;
  const children = Object.values(node).flatMap((v) =>
    Array.isArray(v) ? v.flatMap(objectSchemas) : objectSchemas(v),
  );
  return node.type === "object" ? [node, ...children] : children;
}

function op(name: string): OperationSpec {
  const [resource = "", operation = ""] = name.split(".");
  const found = getOperation(resource, operation);
  if (found === undefined) throw new Error(`no operation ${name}`);
  return found;
}

describe("HighLevel spec registry", () => {
  it("every entry compiles with Ajv and names a configured scope", () => {
    const scopes: readonly string[] = DEFAULTS.highLevel.scopes;
    for (const entry of OPERATIONS) {
      const name = functionName(entry);
      expect(() => new Ajv({ allErrors: true, strict: true }).compile(entry.params), name).not.toThrow();
      expect(scopes, name).toContain(entry.scope);
      expect(entry.risk, name).toBe("read");
      expect(entry.version, name).not.toBe("");
      expect(entry.docsUrl, name).toMatch(/^https:\/\/marketplace\.gohighlevel\.com\/docs\//);

      const objects = objectSchemas(entry.params);
      expect(objects[0], name).toBe(entry.params);
      for (const schema of objects) {
        expect(schema.additionalProperties, name).toBe(false);
        expect(Object.keys((schema.properties ?? {}) as object), name).not.toContain("locationId");
      }

      // Every param except the cursor has a target, and every target is a param.
      const props = Object.keys((entry.params.properties ?? {}) as object).filter((p) => p !== "cursor");
      expect(Object.keys(entry.paramsIn).sort(), name).toEqual(props.sort());
      // Path placeholders and path params match one to one, and are required.
      const placeholders = [...entry.path.matchAll(/\{(\w+)\}/g)].map((m) => m[1]);
      const pathParams = Object.entries(entry.paramsIn).filter(([, t]) => t === "path").map(([p]) => p);
      expect(pathParams.sort(), name).toEqual(placeholders.sort());
      for (const p of pathParams) expect(entry.params.required, name).toContain(p);
      // A GET has no body: nothing may be sent there.
      if (entry.method === "GET") {
        expect(Object.values(entry.paramsIn), name).not.toContain("body");
        expect(entry.locationId, name).not.toBe("body");
        if (entry.kind === "list") expect(entry.pagination.style, name).not.toBe("searchAfter");
      }
      // A page size default exists for every paginated entry that pages by size.
      if (entry.kind === "list" && "limitParam" in entry.pagination) {
        expect(entry.defaults?.[entry.pagination.limitParam], name).toEqual(expect.any(Number));
      }
      // A paginated list takes a cursor; anything else doesn't.
      const paginated = entry.kind === "list" && entry.pagination.style !== "none";
      expect("cursor" in ((entry.params.properties ?? {}) as object), name).toBe(paginated);
      // Response fields: listed for every entry, unique, starting with the record's id.
      const fields = entry.responseFields ?? [];
      expect(fields[0], name).toBe("id");
      expect(new Set(fields).size, name).toBe(fields.length);
      for (const field of fields) expect(field, name).toMatch(/^[A-Za-z][A-Za-z0-9]*$/);
    }
  });

  it("names are unique and READ_FUNCTIONS lists them sorted", () => {
    const names = OPERATIONS.map(functionName);
    expect(new Set(names).size).toBe(names.length);
    expect(READ_FUNCTIONS).toEqual([
      "calendars.getEvents",
      "calendars.list",
      "contacts.get",
      "contacts.search",
      "conversations.getMessages",
      "conversations.search",
    ]);
  });

  it("unknown operations are undefined", () => {
    expect(getOperation("contacts", "delete")).toBeUndefined();
    expect(getOperation("contacts.search", "")).toBeUndefined();
    expect(getOperation("constructor", "prototype")).toBeUndefined();
  });

  it("a locationId in the params is an error at /locationId", () => {
    expect(validateParams(op("contacts.search"), { query: "tom", locationId: "other" })).toEqual([
      { path: "/locationId", message: "must NOT have additional properties" },
    ]);
  });

  it("reports every bad field with its own path", () => {
    expect(validateParams(op("contacts.search"), { query: "x".repeat(76), pageLimit: 0 })).toEqual([
      { path: "/query", message: expect.any(String) },
      { path: "/pageLimit", message: expect.any(String) },
    ]);
    expect(validateParams(op("contacts.get"), {})).toEqual([
      { path: "/contactId", message: "must have required property 'contactId'" },
    ]);
    expect(validateParams(op("contacts.get"), { contactId: "../locations" })).toEqual([
      { path: "/contactId", message: expect.stringMatching(/pattern/) },
    ]);
  });

  it("accepts valid params", () => {
    expect(validateParams(op("contacts.search"), {})).toEqual([]);
    expect(validateParams(op("contacts.search"), { query: "tom", pageLimit: 50, cursor: "abc_-1" })).toEqual([]);
    expect(validateParams(op("calendars.list"), {})).toEqual([]);
    expect(
      validateParams(op("calendars.getEvents"), { calendarId: "cal1", startTime: 1, endTime: 2 }),
    ).toEqual([]);
  });

  it("calendar events need exactly one of calendarId, groupId or userId", () => {
    const events = op("calendars.getEvents");
    expect(validateParams(events, { startTime: 1, endTime: 2 })).not.toEqual([]);
    expect(validateParams(events, { calendarId: "a", groupId: "b", startTime: 1, endTime: 2 })).not.toEqual([]);
    expect(validateParams(events, { userId: "u", startTime: 1, endTime: 2 })).toEqual([]);
  });

  it("a non-object body is an error at the root", () => {
    expect(validateParams(op("calendars.list"), [])).toEqual([{ path: "/", message: "must be object" }]);
  });
});
