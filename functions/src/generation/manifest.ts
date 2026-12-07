// Static scan of a project for its HighLevel calls, and the content of the
// server-owned `app.manifest.json` (S6 AC9, AC11, spec small call c).
//
// A call counts when it goes through a binding imported from
// src/lib/highlevel.ts, the way generated code is told to call it:
//   import { contacts } from "../lib/highlevel";      contacts.search({...})
//   import { contacts as c } from "../lib/highlevel"; c.search({...})
//   import * as hl from "../lib/highlevel";           hl.contacts.search({...})
// Calls are found in the whole file text (a .vue template can call an
// imported binding too). A local array named `contacts` that isn't imported
// from the module is not a call. The validator uses the same scan for its
// `unknown-highlevel-function` rule, so the two always agree.
import { posix } from "node:path";

import { parse as parseScript } from "@babel/parser";
import { parse as parseSfc } from "@vue/compiler-sfc";

import { functionName, getOperation, OPERATIONS } from "../highlevel/spec/index.js";
import { HIGHLEVEL_HELPER_EXPORTS, HIGHLEVEL_MODULE_PATH } from "./highlevelModule.js";

/** Project files by path: a Map or a plain record. */
export type FileMap = ReadonlyMap<string, string> | Readonly<Record<string, string>>;

export function fileEntries(files: FileMap): [string, string][] {
  return files instanceof Map ? [...files.entries()] : Object.entries(files as Record<string, string>);
}

/** The script code of a file: a .ts file whole, a .vue file's `<script>` and `<script setup>` blocks. */
export function scriptBlocks(path: string, content: string): string[] {
  if (path.endsWith(".ts")) return [content];
  if (!path.endsWith(".vue")) return [];
  const { descriptor } = parseSfc(content, { filename: path });
  return [descriptor.script?.content, descriptor.scriptSetup?.content].filter((c): c is string => c !== undefined);
}

/** Babel parse of TypeScript module code (throws on a syntax error). */
export function parseTs(code: string) {
  return parseScript(code, { sourceType: "module", plugins: ["typescript"] });
}

/** The project path a relative specifier points to (no extension added), or null for a bare specifier. */
export function resolveRelative(importer: string, specifier: string): string | null {
  if (!specifier.startsWith("./") && !specifier.startsWith("../")) return null;
  return posix.normalize(posix.join(posix.dirname(importer), specifier));
}

/** True when the specifier, from this file, names src/lib/highlevel.ts (with or without `.ts`). */
export function isHighLevelImport(importer: string, specifier: string): boolean {
  const target = resolveRelative(importer, specifier);
  return target === HIGHLEVEL_MODULE_PATH || target === HIGHLEVEL_MODULE_PATH.replace(/\.ts$/, "");
}

export interface HighLevelUsage {
  /** Every `resource.function` called, as written (known or not), with its file. */
  calls: { path: string; name: string }[];
  /** Names imported from the module that it doesn't export (e.g. `invoices`, `default`). */
  unknownImports: { path: string; name: string }[];
}

const RESOURCES = new Set(OPERATIONS.map((op) => op.resource));
const HELPERS = new Set<string>(HIGHLEVEL_HELPER_EXPORTS);
const IDENT = "[A-Za-z_$][\\w$]*";

function escapeRegExp(s: string): string {
  return s.replace(/[$]/g, "\\$&");
}

/** Bindings a file imports from the module: local name → resource, and namespace names. */
function bindingsOf(path: string, content: string, unknown: HighLevelUsage["unknownImports"]) {
  const resources = new Map<string, string>();
  const namespaces: string[] = [];
  let blocks: string[];
  try {
    blocks = scriptBlocks(path, content);
  } catch {
    return { resources, namespaces }; // the validator reports the compile error
  }
  for (const code of blocks) {
    let ast;
    try {
      ast = parseTs(code);
    } catch {
      continue; // the validator reports the syntax error
    }
    for (const node of ast.program.body) {
      if (node.type !== "ImportDeclaration" || node.importKind === "type") continue;
      if (!isHighLevelImport(path, node.source.value)) continue;
      for (const spec of node.specifiers) {
        if (spec.type === "ImportNamespaceSpecifier") namespaces.push(spec.local.name);
        else if (spec.type === "ImportDefaultSpecifier") unknown.push({ path, name: "default" });
        else if (spec.importKind !== "type") {
          const imported = spec.imported.type === "Identifier" ? spec.imported.name : spec.imported.value;
          if (HELPERS.has(imported)) continue;
          if (RESOURCES.has(imported)) resources.set(spec.local.name, imported);
          else unknown.push({ path, name: imported });
        }
      }
    }
  }
  return { resources, namespaces };
}

/**
 * Scans the project's .ts and .vue files (the module itself excluded) for HighLevel uses:
 * any member access on an imported resource, called or passed by reference.
 */
export function scanHighLevelUsage(files: FileMap): HighLevelUsage {
  const usage: HighLevelUsage = { calls: [], unknownImports: [] };
  for (const [path, content] of fileEntries(files)) {
    if (path === HIGHLEVEL_MODULE_PATH || !(path.endsWith(".ts") || path.endsWith(".vue"))) continue;
    const { resources, namespaces } = bindingsOf(path, content, usage.unknownImports);
    for (const [local, resource] of resources) {
      const re = new RegExp(`(?<![\\w$.])${escapeRegExp(local)}\\s*\\??\\.\\s*(${IDENT})`, "g");
      for (const m of content.matchAll(re)) usage.calls.push({ path, name: `${resource}.${m[1]}` });
    }
    for (const ns of namespaces) {
      const re = new RegExp(
        `(?<![\\w$.])${escapeRegExp(ns)}\\s*\\??\\.\\s*(${IDENT})\\s*\\??\\.\\s*(${IDENT})`,
        "g",
      );
      for (const m of content.matchAll(re)) usage.calls.push({ path, name: `${m[1]}.${m[2]}` });
    }
  }
  return usage;
}

/** True when `resource.function` is a spec operation. */
export function isKnownFunction(name: string): boolean {
  const [resource = "", operation = "", ...rest] = name.split(".");
  return rest.length === 0 && getOperation(resource, operation) !== undefined;
}

export interface AppManifest {
  /** `resource.operation` names the code calls, sorted, only spec operations. */
  functions: string[];
  /** OAuth scopes those functions need, from the spec, sorted. */
  scopes: string[];
}

/** The manifest of a project: the functions its code calls and their scopes. */
export function buildManifest(files: FileMap): AppManifest {
  const names = new Set(scanHighLevelUsage(files).calls.map((c) => c.name).filter(isKnownFunction));
  const ops = OPERATIONS.filter((op) => names.has(functionName(op)));
  return {
    functions: ops.map(functionName).sort(),
    scopes: [...new Set(ops.map((op) => op.scope))].sort(),
  };
}

/** Version of the `app.manifest.json` format. */
export const MANIFEST_FORMAT_VERSION = 1;

/** The content of `app.manifest.json`: stable key order, two-space indent, trailing newline. */
export function manifestJson(manifest: AppManifest): string {
  const body = {
    version: MANIFEST_FORMAT_VERSION,
    functions: [...manifest.functions],
    scopes: [...manifest.scopes],
  };
  return `${JSON.stringify(body, null, 2)}\n`;
}
