// The generated src/lib/highlevel.ts (S6 AC11). Checked statically only:
// generated code is never evaluated in Genesis (it runs only in the preview).
import { parse } from "@babel/parser";
import { describe, expect, it } from "vitest";

import { functionName, OPERATIONS } from "../highlevel/spec/index.js";
import { apiReference } from "./apiReference.js";
import { HIGHLEVEL_HELPER_EXPORTS, HIGHLEVEL_MODULE_PATH, highlevelModuleSource, paramsTypeName } from "./highlevelModule.js";
import { buildManifest } from "./manifest.js";
import { checkSyntax, validateFiles } from "./validator.js";

const OPTIONS = { requestTimeoutMs: 15_000 };
const source = highlevelModuleSource(OPTIONS);

/** Top-level export names and, for `export const x = { ... }`, the object's method names. */
function exportsOf(code: string): Map<string, string[]> {
  const ast = parse(code, { sourceType: "module", plugins: ["typescript"] });
  const out = new Map<string, string[]>();
  for (const node of ast.program.body) {
    if (node.type !== "ExportNamedDeclaration" || node.declaration == null) continue;
    const decl = node.declaration;
    if (decl.type === "VariableDeclaration") {
      for (const d of decl.declarations) {
        if (d.id.type !== "Identifier") continue;
        const methods =
          d.init?.type === "ObjectExpression"
            ? d.init.properties.flatMap((p) =>
                p.type === "ObjectMethod" && p.key.type === "Identifier" ? [p.key.name] : [],
              )
            : [];
        out.set(d.id.name, methods);
      }
    } else if ("id" in decl && decl.id?.type === "Identifier") {
      out.set(decl.id.name, []);
    }
  }
  return out;
}

describe("highlevelModuleSource", () => {
  it("parses as TypeScript and imports only ./genesisRuntime", () => {
    const ast = parse(source, { sourceType: "module", plugins: ["typescript"] });
    const imports = ast.program.body.filter((n) => n.type === "ImportDeclaration");
    expect(imports.map((n) => (n.type === "ImportDeclaration" ? n.source.value : ""))).toEqual(["./genesisRuntime"]);
  });

  it("one function per spec operation, grouped by resource", () => {
    const exported = exportsOf(source);
    const calls = [...exported.entries()].flatMap(([resource, methods]) => methods.map((m) => `${resource}.${m}`));
    expect(calls.sort()).toEqual(OPERATIONS.map(functionName).sort());
    for (const helper of HIGHLEVEL_HELPER_EXPORTS) expect(exported.has(helper), helper).toBe(true);
    for (const op of OPERATIONS) expect(exported.has(paramsTypeName(op)), paramsTypeName(op)).toBe(true);
  });

  it("posts to the gateway with the pass as a bearer token and a timeout", () => {
    expect(source).toContain("fetch(`${runtime.apiBase}/v1/gateway/${resource}/${operation}`");
    expect(source).toContain('method: "POST"');
    expect(source).toContain("Authorization: `Bearer ${runtime.pass}`");
    expect(source).toContain("const REQUEST_TIMEOUT_MS = 15000;");
    expect(source).toContain("signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)");
  });

  it("lists return the page, gets unwrap the item; typed params follow the schema", () => {
    expect(source).toContain(
      '  async search(params: ContactsSearchParams = {}): Promise<Page<HighLevelRecord>> {\n    return (await call("contacts", "search", params)) as Page<HighLevelRecord>;',
    );
    expect(source).toContain(
      '  async get(params: ContactsGetParams): Promise<HighLevelRecord> {\n    return ((await call("contacts", "get", params)) as { item: HighLevelRecord }).item;',
    );
    expect(source).toMatch(/export interface ContactsGetParams \{\n {2}contactId: string;\n\}/);
    expect(source).toContain("  startTime: number;");
    // getEvents needs one of three IDs: no `= {}` default, and the rule is documented.
    expect(source).toContain("async getEvents(params: CalendarsGetEventsParams)");
    expect(source).toContain("Give exactly one of calendarId, groupId, userId.");
  });

  it("passes the validator, and an app calling every function validates", () => {
    expect(checkSyntax(HIGHLEVEL_MODULE_PATH, source)).toBeNull();
    const resources = [...new Set(OPERATIONS.map((op) => op.resource))];
    const calls = OPERATIONS.map((op) => `  void ${op.resource}.${op.operation}({} as never);`).join("\n");
    const files = {
      [HIGHLEVEL_MODULE_PATH]: source,
      "src/main.ts": 'import { createApp } from "vue";\nimport App from "./App.vue";\ncreateApp(App).mount("#app");\n',
      "src/App.vue": `<script setup lang="ts">\nimport { ${resources.join(", ")} } from "./lib/highlevel";\nfunction all() {\n${calls}\n}\n</script>\n<template><button @click="all">Go</button></template>\n`,
    };
    const result = validateFiles({
      files,
      changed: ["src/main.ts", "src/App.vue"],
      limits: { maxFiles: 12, maxFileBytes: 40_000, maxProjectBytes: 150_000 },
    });
    expect(result).toEqual({ ok: true, failures: [], flags: [] });
    expect(buildManifest(files).functions).toEqual(OPERATIONS.map(functionName).sort());
  });

  it("is deterministic and rejects a bad timeout", () => {
    expect(highlevelModuleSource(OPTIONS)).toBe(source);
    expect(() => highlevelModuleSource({ requestTimeoutMs: 0 })).toThrow();
  });
});

describe("apiReference", () => {
  const text = apiReference();

  it("lists every spec operation with its required params", () => {
    for (const op of OPERATIONS) {
      expect(text).toContain(`### ${functionName(op)}\n${functionName(op)}(`);
      for (const name of (op.params.required ?? []) as string[]) {
        expect(text).toMatch(new RegExp(`### ${functionName(op).replace(".", "\\.")}[\\s\\S]*?- ${name}: \\w+, required`));
      }
    }
  });

  it("describes returns, Load more and the one-of rule", () => {
    expect(text).toContain("contacts.search(params?: { query?: string; pageLimit?: number; cursor?: string }): Promise<Page<HighLevelRecord>>");
    expect(text).toContain("contacts.get(params: { contactId: string }): Promise<HighLevelRecord>");
    expect(text).toContain("- pageLimit: number, optional, integer, 1–100, default 20");
    expect(text).toContain("Load more: call again with the same params plus cursor: nextCursor");
    expect(text).toContain("everything comes in one page");
    expect(text).toContain("Give exactly one of: calendarId, groupId, userId.");
    expect(text).toContain("Each item has: id, contactName, firstName, lastName, email, phone,");
    expect(text).toContain("The record has: id, name, firstName,");
    expect(text).toMatch(/### calendars\.getEvents[\s\S]*?Each item has: id, title, startTime, endTime, calendarId,/);
    expect(apiReference()).toBe(text);
  });
});
