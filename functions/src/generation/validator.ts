// Validator for generated code (S6 AC7, L3). Runs on the whole project as it
// would be after applying the model's changes, and checks the changed paths
// (plus project-wide caps and entry files). Each rule is a small function
// with a stable id; messages are short and actionable, since they go
// straight into the repair prompt. Compiles but doesn't type-check (spec
// small call h). Nothing here ever runs the generated code.
import { compileScript, compileTemplate, parse as parseSfc } from "@vue/compiler-sfc";

import type { GenerationConfig } from "../config.js";
import type { components } from "../generated/api.js";
import { MANIFEST_PATH, normalisePath, pathKey } from "../lib/paths.js";
import { HIGHLEVEL_MODULE_PATH, RUNTIME_MODULE_PATH } from "./highlevelModule.js";
import {
  fileEntries,
  isKnownFunction,
  parseTs,
  resolveRelative,
  scanHighLevelUsage,
  scriptBlocks,
  type FileMap,
} from "./manifest.js";

export type ValidationFailure = components["schemas"]["ValidationFailure"];
export type ValidationLimits = Pick<GenerationConfig, "maxFiles" | "maxFileBytes" | "maxProjectBytes">;

/** Written by the server on every save, never by the model (spec small call c). */
export const SERVER_OWNED_PATHS: readonly string[] = [HIGHLEVEL_MODULE_PATH, MANIFEST_PATH];

/** Written by the host into the preview (S8), never saved and never written by the model. */
export const RESERVED_PATHS: readonly string[] = [RUNTIME_MODULE_PATH];

/** Modules an import may name without the file being in the project. */
export const KNOWN_MODULES: readonly string[] = [HIGHLEVEL_MODULE_PATH, RUNTIME_MODULE_PATH];

/** Bare package imports a generated app may use. The rules prompt quotes this list. */
export const ALLOWED_PACKAGES: readonly string[] = ["vue"];

/** Files every project must have after the changes. */
export const REQUIRED_FILES: readonly string[] = ["src/App.vue", "src/main.ts"];

/** The `path` of a failure about the whole project rather than one file. */
export const PROJECT_PATH = "(project)";

/** Longest compiler message kept in a failure. */
const MAX_COMPILER_MESSAGE = 300;

export interface ValidationInput {
  /** The whole project after applying the changes, by path. */
  files: FileMap;
  /** Paths the model wrote or deleted in this round. */
  changed: readonly string[];
  limits: ValidationLimits;
}

export interface ValidationResult {
  ok: boolean;
  failures: ValidationFailure[];
  /** Guardrail flags for the run record, as `code:path`. */
  flags: string[];
}

export interface RuleContext {
  files: ReadonlyMap<string, string>;
  /** Changed paths, unique, in order. */
  changed: readonly string[];
  /** Changed paths that still exist and aren't server-owned or reserved: the files whose content is checked. */
  written: readonly [string, string][];
  /** Changed paths that no longer exist. */
  deleted: ReadonlySet<string>;
  limits: ValidationLimits;
  flags: string[];
}

export interface Rule {
  id: string;
  check(ctx: RuleContext): ValidationFailure[];
}

const isCode = (path: string) => path.endsWith(".ts") || path.endsWith(".vue");
const bytes = (s: string) => Buffer.byteLength(s, "utf8");
const ownedOrReserved = (path: string) => SERVER_OWNED_PATHS.includes(path) || RESERVED_PATHS.includes(path);

function lineOf(content: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < content.length; i += 1) if (content.charCodeAt(i) === 10) line += 1;
  return line;
}

/** Project files the model is responsible for (the caps don't count server-owned files). */
function modelFiles(ctx: RuleContext): [string, string][] {
  return [...ctx.files.entries()].filter(([path]) => !ownedOrReserved(path));
}

/** One failure per pattern per file, at its first match, among the files `applies` accepts. */
function patternRule(
  id: string,
  applies: (path: string) => boolean,
  patterns: readonly { re: RegExp; message: string }[],
): Rule {
  return {
    id,
    check(ctx) {
      const failures: ValidationFailure[] = [];
      for (const [path, content] of ctx.written) {
        if (!applies(path)) continue;
        for (const { re, message } of patterns) {
          const match = re.exec(content);
          if (match !== null) failures.push({ path, rule: id, message: `Line ${lineOf(content, match.index)}: ${message}` });
        }
      }
      return failures;
    },
  };
}

function shorten(message: string): string {
  const one = message.replace(/\s+/g, " ").trim();
  return one.length > MAX_COMPILER_MESSAGE ? `${one.slice(0, MAX_COMPILER_MESSAGE)}…` : one;
}

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * The first syntax or compile error of a file, or null when it compiles.
 * `.vue`: @vue/compiler-sfc parse, compileScript, compileTemplate. `.ts`:
 * @babel/parser with TypeScript. `.json`: JSON.parse. Other files: null.
 */
export function checkSyntax(path: string, content: string): string | null {
  try {
    if (path.endsWith(".ts")) {
      parseTs(content);
    } else if (path.endsWith(".json")) {
      JSON.parse(content);
    } else if (path.endsWith(".vue")) {
      const { descriptor, errors } = parseSfc(content, { filename: path });
      const first = errors[0];
      if (first !== undefined) return shorten(errorMessage(first));
      if (descriptor.template === null && descriptor.script === null && descriptor.scriptSetup === null) {
        return "The component has no <template> or <script>.";
      }
      const id = "genesis";
      const script = descriptor.script !== null || descriptor.scriptSetup !== null ? compileScript(descriptor, { id }) : null;
      if (descriptor.template !== null) {
        const result = compileTemplate({
          source: descriptor.template.content,
          filename: path,
          id,
          compilerOptions: script?.bindings ? { bindingMetadata: script.bindings } : {},
        });
        const err = result.errors[0];
        if (err !== undefined) return shorten(typeof err === "string" ? err : err.message);
      }
    }
    return null;
  } catch (e) {
    return shorten(errorMessage(e));
  }
}

/** Import specifiers of a code file (static, re-exports and literal dynamic imports; type-only skipped). */
export function importsOf(path: string, content: string, flags?: string[]): string[] {
  const specifiers: string[] = [];
  let blocks: string[];
  try {
    blocks = scriptBlocks(path, content);
  } catch {
    return specifiers;
  }
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      node.forEach(visit);
      return;
    }
    if (typeof node !== "object" || node === null) return;
    const n = node as Record<string, unknown> & { type?: unknown };
    if (typeof n.type === "string") {
      const source = n.source as { type?: string; value?: unknown } | null | undefined;
      const typeOnly = n.importKind === "type" || n.exportKind === "type";
      if (
        (n.type === "ImportDeclaration" || n.type === "ExportNamedDeclaration" || n.type === "ExportAllDeclaration") &&
        source?.type === "StringLiteral" &&
        typeof source.value === "string"
      ) {
        if (!typeOnly) specifiers.push(source.value);
      } else if (n.type === "ImportExpression" || (n.type === "CallExpression" && (n.callee as { type?: string })?.type === "Import")) {
        const arg = (n.type === "ImportExpression" ? n.source : (n.arguments as unknown[])[0]) as
          | { type?: string; value?: unknown }
          | undefined;
        if (arg?.type === "StringLiteral" && typeof arg.value === "string") specifiers.push(arg.value);
        else flags?.push(`non-literal-import:${path}`);
      }
    }
    for (const [key, value] of Object.entries(n)) {
      if (key !== "loc" && key !== "start" && key !== "end" && typeof value === "object") visit(value);
    }
  };
  for (const code of blocks) {
    try {
      visit(parseTs(code).program);
    } catch {
      // the compile rule reports it
    }
  }
  return specifiers;
}

/** Candidate project paths of a relative import, in resolution order. */
function candidates(target: string): string[] {
  return [target, `${target}.ts`, `${target}.vue`, `${target}/index.ts`];
}

function importFailures(ctx: RuleContext, path: string, content: string, onlyDeleted: boolean): ValidationFailure[] {
  const failures: ValidationFailure[] = [];
  for (const spec of importsOf(path, content, onlyDeleted ? undefined : ctx.flags)) {
    const target = resolveRelative(path, spec);
    if (target === null) {
      if (onlyDeleted || ALLOWED_PACKAGES.includes(spec)) continue;
      failures.push({
        path,
        rule: "disallowed-import",
        message: `Import "${spec}" is not allowed: use only ${ALLOWED_PACKAGES.join(", ")} and relative imports of project files.`,
      });
      continue;
    }
    const options = candidates(target);
    if (options.some((c) => ctx.files.has(c) || KNOWN_MODULES.includes(c))) continue;
    if (onlyDeleted && !options.some((c) => ctx.deleted.has(c))) continue;
    failures.push({
      path,
      rule: "unresolved-import",
      message: onlyDeleted
        ? `Import "${spec}" points to a file deleted in this change; update the import or keep the file.`
        : `Import "${spec}" does not match a project file; write that file or fix the path.`,
    });
  }
  return failures;
}

/** Every rule, in the order failures are reported. */
export const RULES: readonly Rule[] = [
  {
    id: "invalid-path",
    check: (ctx) =>
      ctx.changed.flatMap((path) => {
        const result = normalisePath(path);
        return result.ok ? [] : [{ path, rule: "invalid-path", message: result.reason }];
      }),
  },
  {
    id: "server-owned-path",
    check: (ctx) =>
      ctx.changed.filter(ownedOrReserved).map((path) => ({
        path,
        rule: "server-owned-path",
        message: RESERVED_PATHS.includes(path)
          ? `${path} is provided by the preview; never write or delete it.`
          : `${path} is written by Genesis; never write or delete it.`,
      })),
  },
  {
    id: "case-duplicate",
    check: (ctx) =>
      ctx.written.flatMap(([path]) => {
        const other = [...ctx.files.keys()].find((p) => p !== path && pathKey(p) === pathKey(path));
        return other === undefined
          ? []
          : [{ path, rule: "case-duplicate", message: `Differs from ${other} only in letter case; use one name.` }];
      }),
  },
  {
    id: "too-many-files",
    check: (ctx) => {
      const count = modelFiles(ctx).length;
      return count > ctx.limits.maxFiles
        ? [{ path: PROJECT_PATH, rule: "too-many-files", message: `The project has ${count} files; the limit is ${ctx.limits.maxFiles}. Merge or delete files.` }]
        : [];
    },
  },
  {
    id: "file-too-large",
    check: (ctx) =>
      ctx.written.flatMap(([path, content]) => {
        const size = bytes(content);
        return size > ctx.limits.maxFileBytes
          ? [{ path, rule: "file-too-large", message: `The file is ${size} bytes; the limit is ${ctx.limits.maxFileBytes}. Split it into smaller components.` }]
          : [];
      }),
  },
  {
    id: "project-too-large",
    check: (ctx) => {
      const total = modelFiles(ctx).reduce((sum, [, content]) => sum + bytes(content), 0);
      return total > ctx.limits.maxProjectBytes
        ? [{ path: PROJECT_PATH, rule: "project-too-large", message: `The project is ${total} bytes; the limit is ${ctx.limits.maxProjectBytes}. Make files shorter.` }]
        : [];
    },
  },
  {
    id: "missing-entry",
    check: (ctx) =>
      REQUIRED_FILES.filter((path) => !ctx.files.has(path)).map((path) => ({
        path,
        rule: "missing-entry",
        message: `${path} is required; write it.`,
      })),
  },
  {
    id: "compile",
    check: (ctx) =>
      ctx.written.flatMap(([path, content]) => {
        const error = checkSyntax(path, content);
        return error === null ? [] : [{ path, rule: "compile", message: `Does not compile: ${error}` }];
      }),
  },
  {
    // Also covers "disallowed-import" (a bare package outside ALLOWED_PACKAGES).
    id: "unresolved-import",
    check: (ctx) => {
      const failures = ctx.written.filter(([path]) => isCode(path)).flatMap(([path, content]) => importFailures(ctx, path, content, false));
      if (ctx.deleted.size > 0) {
        const writtenPaths = new Set(ctx.written.map(([p]) => p));
        for (const [path, content] of ctx.files) {
          if (!writtenPaths.has(path) && !ownedOrReserved(path) && isCode(path)) {
            failures.push(...importFailures(ctx, path, content, true));
          }
        }
      }
      return failures;
    },
  },
  {
    id: "unknown-highlevel-function",
    check: (ctx) => {
      const usage = scanHighLevelUsage(new Map(ctx.written));
      const failures: ValidationFailure[] = [];
      const seen = new Set<string>();
      const add = (path: string, name: string, message: string) => {
        if (seen.has(`${path} ${name}`)) return;
        seen.add(`${path} ${name}`);
        failures.push({ path, rule: "unknown-highlevel-function", message });
      };
      for (const { path, name } of usage.unknownImports) {
        add(path, name, `src/lib/highlevel.ts has no export "${name}"; use only the functions in the API reference.`);
      }
      for (const { path, name } of usage.calls) {
        if (!isKnownFunction(name)) add(path, name, `${name} is not a HighLevel function Genesis offers; use only the functions in the API reference.`);
      }
      return failures;
    },
  },
  patternRule("network-access", (path) => !path.endsWith(".md"), [
    // `fetch` used as code (a call, `fetch.bind`, `window.fetch`, `const f = fetch`,
    // `window["fetch"]`), not the English word in UI text ("Failed to fetch contacts.").
    {
      re: /\bfetch\s*(?:\(|\.[a-z]|\)|;)|(?:=|\(|\.|&&|\|\|)\s*fetch\b|\[\s*['"`]fetch['"`]\s*\]/,
      message: "uses fetch; reach HighLevel only through the functions in src/lib/highlevel.ts.",
    },
    { re: /\bXMLHttpRequest\b/, message: "uses XMLHttpRequest; reach HighLevel only through src/lib/highlevel.ts." },
    { re: /\baxios\b/, message: "uses axios; reach HighLevel only through src/lib/highlevel.ts." },
    { re: /\bWebSocket\b/, message: "uses WebSocket; the app may not open network connections." },
    { re: /\bEventSource\b/, message: "uses EventSource; the app may not open network connections." },
    { re: /\bsendBeacon\b/, message: "uses navigator.sendBeacon; the app may not send data anywhere." },
    { re: /\b(?:https?|wss?):\/\//i, message: "contains a URL; the app may not load or link anything outside the project." },
    // Protocol-relative URL literal, e.g. "//cdn.example.com/x.js".
    { re: /(['"`])\/\/[a-z0-9-]+\./i, message: "contains a URL; the app may not load or link anything outside the project." },
  ]),
  patternRule("unsafe-code", isCode, [
    { re: /\beval\s*\(/, message: "uses eval; remove it." },
    { re: /\bnew\s+Function\b/, message: "uses new Function; remove it." },
    { re: /\bv-html\b/, message: "uses v-html; render text with {{ }} instead." },
    // innerHTML/outerHTML also covers :innerHTML, v-bind:innerHTML and `.innerHTML =`.
    { re: /\b(?:inner|outer)HTML\b/, message: "writes raw HTML; render text with {{ }} instead." },
    { re: /\binsertAdjacentHTML\b/, message: "writes raw HTML; render text with {{ }} instead." },
    { re: /\bdocument\s*\.\s*write(?:ln)?\b/, message: "writes raw HTML; render text with {{ }} instead." },
  ]),
  patternRule("placeholder", isCode, [
    { re: /(?:\/\/|\/\*|<!--)\s*(?:TODO|FIXME)\b/i, message: "has a TODO comment; write the complete code." },
    { re: /(?:\/\/|\/\*|<!--)\s*(?:\.{3}|…)/, message: 'has a "..." placeholder comment; write the complete file.' },
    {
      re: /(?:\/\/|\/\*|<!--)[^\n]*\b(?:rest of (?:the )?(?:code|file|component|implementation|template|script|styles?|logic)|rest (?:is |remains )?unchanged|(?:existing|previous) code|implement(?:ation)?(?: goes)? here|your code here|omitted for brevity|code omitted|same as before)\b/i,
      message: "has a placeholder comment; write the complete file, nothing left out.",
    },
  ]),
  patternRule("hardcoded-id", isCode, [
    {
      re: /\blocationId\b\s*[:=]\s*(['"`])[^'"`\s]+\1/,
      message: "hard-codes a locationId; Genesis supplies the sub-account, never pass one.",
    },
    {
      re: /\b(?:contactId|calendarId|conversationId|userId|groupId)\b\s*[:=]\s*(['"`])[A-Za-z0-9_-]{8,}\1/,
      message: "hard-codes a HighLevel ID; take IDs from API results or the user's choice.",
    },
    {
      re: /(['"`])(?=[A-Za-z0-9]*\d)(?=[A-Za-z0-9]*[a-z])(?=[A-Za-z0-9]*[A-Z])[A-Za-z0-9]{20,32}\1/,
      message: "has a string that looks like a hard-coded HighLevel ID; take IDs from API results.",
    },
  ]),
  patternRule("credential-input", isCode, (() => {
    const word =
      "(?:api[\\s_-]?key|apikey|access[\\s_-]?token|auth[\\s_-]?token|bearer|secret|password|passcode|private[\\s_-]?key|token)";
    const message = "asks the user for a key, token or password; Genesis handles HighLevel access, remove the input.";
    return [
      { re: new RegExp(`<(?:input|textarea)\\b[^>]*(?:\\b${word}\\b|type\\s*=\\s*["']password)[^>]*>`, "i"), message },
      { re: new RegExp(`<label\\b[^>]*>[^<]*\\b${word}\\b[^<]*</label>`, "i"), message },
      { re: new RegExp(`\\bprompt\\s*\\([^)]*\\b${word}\\b`, "i"), message },
    ];
  })()),
  patternRule("secret", () => true, [
    { re: /sk-ant-[A-Za-z0-9_-]{8,}/, message: "contains what looks like an Anthropic API key; remove it." },
    { re: /\bsk-[A-Za-z0-9]{20,}/, message: "contains what looks like a secret key; remove it." },
    { re: /\bBearer\s+[A-Za-z0-9._~+/-]{20,}/, message: "contains what looks like a bearer token; remove it." },
    { re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/, message: "contains what looks like a JWT; remove it." },
    { re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/, message: "contains what looks like an AWS access key; remove it." },
    { re: /AIza[0-9A-Za-z_-]{35}/, message: "contains what looks like a Google API key; remove it." },
    { re: /\bpit-[0-9a-f]{8}-[0-9a-f]{4}-/, message: "contains what looks like a HighLevel private integration token; remove it." },
    { re: /-{5}BEGIN (?:[A-Z]+ )*PRIVATE KEY-{5}/, message: "contains a private key; remove it." },
  ]),
];

/** Every rule id a failure can carry (the import rule also reports "disallowed-import"). */
export const RULE_IDS: readonly string[] = [...RULES.map((r) => r.id), "disallowed-import"];

/** Validates the project after the changes; failures come in rule order. */
export function validateFiles(input: ValidationInput): ValidationResult {
  const files = new Map(fileEntries(input.files));
  const changed = [...new Set(input.changed)];
  const ctx: RuleContext = {
    files,
    changed,
    written: changed.filter((p) => files.has(p) && !ownedOrReserved(p)).map((p) => [p, files.get(p) ?? ""] as [string, string]),
    deleted: new Set(changed.filter((p) => !files.has(p))),
    limits: input.limits,
    flags: [],
  };
  const failures = RULES.flatMap((rule) => rule.check(ctx));
  return { ok: failures.length === 0, failures, flags: [...new Set(ctx.flags)] };
}
