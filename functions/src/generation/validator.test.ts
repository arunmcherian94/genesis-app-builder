// Validator (S6 AC7): a clean project passes, then one test per rule.
// Fake secrets are assembled at runtime so the repo's own secret scan
// doesn't flag this file.
import { describe, expect, it } from "vitest";

import { highlevelModuleSource } from "./highlevelModule.js";
import { manifestJson } from "./manifest.js";
import {
  ALLOWED_PACKAGES,
  checkSyntax,
  PROJECT_PATH,
  RULE_IDS,
  RULES,
  validateFiles,
  type ValidationLimits,
} from "./validator.js";

const LIMITS: ValidationLimits = { maxFiles: 12, maxFileBytes: 40_000, maxProjectBytes: 150_000 };

const MAIN = `import { createApp } from "vue";
import App from "./App.vue";
import "./style.css";
createApp(App).mount("#app");
`;

const APP = `<script setup lang="ts">
import { onMounted, ref } from "vue";
import { contacts, HighLevelError, type HighLevelRecord } from "./lib/highlevel";
import ContactList from "./components/ContactList.vue";

const items = ref<HighLevelRecord[]>([]);
const nextCursor = ref<string | null>(null);
const error = ref("");

async function load(cursor?: string) {
  try {
    const page = await contacts.search(cursor ? { cursor } : {});
    items.value.push(...page.items);
    nextCursor.value = page.nextCursor;
  } catch (e) {
    error.value = e instanceof HighLevelError ? e.detail : "Something went wrong.";
  }
}
onMounted(() => load());
</script>

<template>
  <main>
    <p v-if="error">{{ error }}</p>
    <ContactList :items="items" />
    <button v-if="nextCursor" @click="load(nextCursor)">Load more</button>
  </main>
</template>
`;

const LIST = `<script setup lang="ts">
defineProps<{ items: Record<string, unknown>[] }>();
</script>
<template>
  <ul><li v-for="(item, i) in items" :key="i">{{ item.firstName }}</li></ul>
</template>
`;

function project(overrides: Record<string, string | null> = {}): Map<string, string> {
  const files = new Map<string, string>([
    ["src/main.ts", MAIN],
    ["src/App.vue", APP],
    ["src/components/ContactList.vue", LIST],
    ["src/style.css", "body { margin: 0; }\n"],
    ["src/lib/highlevel.ts", highlevelModuleSource({ requestTimeoutMs: 15_000 })],
    ["app.manifest.json", manifestJson({ functions: ["contacts.search"], scopes: ["contacts.readonly"] })],
  ]);
  for (const [path, content] of Object.entries(overrides)) {
    if (content === null) files.delete(path);
    else files.set(path, content);
  }
  return files;
}

/** Validates the project with `overrides` applied, checking the overridden paths. */
function run(overrides: Record<string, string | null>, limits = LIMITS) {
  return validateFiles({ files: project(overrides), changed: Object.keys(overrides), limits });
}

const rules = (result: ReturnType<typeof run>) => [...new Set(result.failures.map((f) => f.rule))];

/** App.vue with one extra line in its script. */
const appWith = (line: string) => APP.replace("onMounted(() => load());", `onMounted(() => load());\n${line}`);

describe("validateFiles", () => {
  it("a clean project passes", () => {
    const changed = ["src/main.ts", "src/App.vue", "src/components/ContactList.vue", "src/style.css"];
    expect(validateFiles({ files: project(), changed, limits: LIMITS })).toEqual({ ok: true, failures: [], flags: [] });
  });

  it("every rule has a unique id", () => {
    expect(new Set(RULES.map((r) => r.id)).size).toBe(RULES.length);
    expect(RULE_IDS).toContain("disallowed-import");
  });

  it("invalid-path: uses the single path function", () => {
    const result = run({ "src/../evil.ts": "export {};", "/abs.ts": "export {};" });
    expect(result.failures.filter((f) => f.rule === "invalid-path").map((f) => f.path)).toEqual(["src/../evil.ts", "/abs.ts"]);
  });

  it("server-owned-path: the model cannot write highlevel.ts, the manifest or genesisRuntime.ts", () => {
    const result = run({
      "src/lib/highlevel.ts": "export const contacts = {};",
      "app.manifest.json": "{}",
      "src/lib/genesisRuntime.ts": "export const runtime = {};",
    });
    expect(result.failures.map((f) => `${f.rule} ${f.path}`)).toEqual([
      "server-owned-path src/lib/highlevel.ts",
      "server-owned-path app.manifest.json",
      "server-owned-path src/lib/genesisRuntime.ts",
    ]);
  });

  it("server-owned-path: deleting a server-owned file is refused too", () => {
    expect(rules(run({ "src/lib/highlevel.ts": highlevelModuleSource({ requestTimeoutMs: 15_000 }) }))).toEqual(["server-owned-path"]);
  });

  it("case-duplicate: paths differing only in case", () => {
    const result = run({ "src/app.vue": "<template><p>x</p></template>" });
    expect(rules(result)).toEqual(["case-duplicate"]);
    expect(result.failures[0]?.message).toContain("src/App.vue");
  });

  it("too-many-files: server-owned files don't count", () => {
    const extra = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`src/f${i}.css`, "a{}"]));
    expect(run(extra).ok).toBe(true); // 4 + 8 = 12 model files
    const result = run({ ...extra, "src/f8.css": "a{}" });
    expect(result.failures).toEqual([{ path: PROJECT_PATH, rule: "too-many-files", message: expect.stringContaining("13 files") }]);
  });

  it("file-too-large", () => {
    expect(rules(run({ "src/big.css": "a".repeat(LIMITS.maxFileBytes + 1) }))).toEqual(["file-too-large"]);
  });

  it("project-too-large", () => {
    const big = "a".repeat(39_000);
    const result = run({ "src/a.css": big, "src/b.css": big, "src/c.css": big, "src/d.css": big });
    expect(rules(result)).toEqual(["project-too-large"]);
    expect(result.failures[0]?.path).toBe(PROJECT_PATH);
  });

  it("missing-entry: App.vue and main.ts must exist after the changes", () => {
    const result = run({ "src/main.ts": null, "src/App.vue": null });
    expect(result.failures.filter((f) => f.rule === "missing-entry").map((f) => f.path)).toEqual(["src/App.vue", "src/main.ts"]);
  });

  it("compile: a .vue template error, a script error, a .ts syntax error and bad JSON", () => {
    const result = run({
      "src/A.vue": "<template><div></template>",
      "src/B.vue": '<script setup lang="ts">\nconst = 1;\n</script>\n<template><p /></template>',
      "src/C.vue": "<template><p>{{ a. }}</p></template>",
      "src/d.ts": "export const x: number = ;",
      "src/e.json": "{ nope }",
    });
    expect(result.failures.filter((f) => f.rule === "compile").map((f) => f.path)).toEqual([
      "src/A.vue",
      "src/B.vue",
      "src/C.vue",
      "src/d.ts",
      "src/e.json",
    ]);
    for (const f of result.failures) expect(f.message).toMatch(/^Does not compile: .+/);
  });

  it("compile: no type-check (a type error still passes)", () => {
    expect(run({ "src/t.ts": 'export const n: number = "text";' }).ok).toBe(true);
  });

  it("unresolved-import: relative imports must reach a project file (.ts, .vue, /index.ts tried)", () => {
    expect(run({ "src/u.ts": 'import { a } from "./util";\nexport { a };', "src/util/index.ts": "export const a = 1;" }).ok).toBe(true);
    const result = run({ "src/u.ts": 'import { a } from "./missing";\nimport X from "../outside.vue";\nexport { a, X };' });
    expect(result.failures.map((f) => f.rule)).toEqual(["unresolved-import", "unresolved-import"]);
  });

  it("unresolved-import: highlevel.ts and genesisRuntime.ts are known modules", () => {
    expect(run({ "src/r.ts": 'import { runtime } from "./lib/genesisRuntime";\nexport const base = runtime.apiBase;' }).ok).toBe(true);
    const files = project({ "src/lib/highlevel.ts": null });
    expect(validateFiles({ files, changed: ["src/App.vue"], limits: LIMITS }).ok).toBe(true);
  });

  it("unresolved-import: deleting a file another file still imports", () => {
    const result = run({ "src/components/ContactList.vue": null });
    expect(result.failures).toEqual([
      { path: "src/App.vue", rule: "unresolved-import", message: expect.stringContaining("deleted") },
    ]);
  });

  it("disallowed-import: bare packages outside the allow-list (an exported constant)", () => {
    expect(ALLOWED_PACKAGES).toEqual(["vue"]);
    const result = run({ "src/p.ts": 'import axios from "axios";\nimport { x } from "@/lib/x";\nexport { axios, x };' });
    expect(result.failures.filter((f) => f.rule === "disallowed-import").map((f) => f.message)).toEqual([
      expect.stringContaining('"axios"'),
      expect.stringContaining('"@/lib/x"'),
    ]);
  });

  it("unknown-highlevel-function: functions and resources not in the spec", () => {
    const result = run({
      "src/App.vue": appWith("void contacts.delete({});"),
      "src/inv.ts": 'import { invoices } from "./lib/highlevel";\nexport const all = () => invoices.list();',
    });
    expect(result.failures.filter((f) => f.rule === "unknown-highlevel-function").map((f) => `${f.path}: ${f.message}`)).toEqual([
      expect.stringMatching(/^src\/inv\.ts: .*no export "invoices"/),
      expect.stringMatching(/^src\/App\.vue: contacts\.delete is not/),
    ]);
  });

  it("unknown-highlevel-function: an unknown function passed by reference", () => {
    const result = run({ "src/App.vue": appWith("load(contacts.nope);") });
    expect(result.failures.filter((f) => f.rule === "unknown-highlevel-function").map((f) => f.message)).toEqual([
      expect.stringMatching(/contacts\.nope is not/),
    ]);
  });

  it("network-access: fetch, XMLHttpRequest, WebSocket and URLs", () => {
    const result = run({
      "src/n1.ts": 'export const go = () => fetch("/x");',
      "src/n2.ts": "export const x = new XMLHttpRequest();",
      "src/n3.ts": "export const w = (u: string) => new WebSocket(u);",
      "src/n4.ts": 'export const u = "https" + "://example.com";\nexport const v = "http://api.test";',
    });
    expect(result.failures.filter((f) => f.rule === "network-access").map((f) => f.path)).toEqual([
      "src/n1.ts",
      "src/n2.ts",
      "src/n3.ts",
      "src/n4.ts",
    ]);
    expect(result.failures.find((f) => f.path === "src/n4.ts")?.message).toMatch(/^Line 2: contains a URL/);
  });

  it("network-access: a bare fetch reference and protocol-relative URLs", () => {
    const result = run({
      "src/f1.ts": "export const f = fetch;",
      "src/f2.ts": "export const g = window.fetch.bind(window);",
      "src/u1.ts": 'export const u = "//cdn.example.com/x.js";',
      "src/u2.ts": "export const v = `//api.test/x`;",
      "src/f3.ts": "export const h = globalThis[\"fetch\"];",
    });
    expect(result.failures.filter((f) => f.rule === "network-access").map((f) => f.path)).toEqual([
      "src/f1.ts",
      "src/f2.ts",
      "src/u1.ts",
      "src/u2.ts",
      "src/f3.ts",
    ]);
  });

  it("network-access: the word fetch in UI text is fine", () => {
    const result = run({
      "src/w1.ts": 'export const msg = "Failed to fetch contacts.";',
      "src/w2.ts": "export const msg2 = \"Couldn't fetch. Try again.\";",
      "src/w3.ts": 'export const msg3 = "Error: fetch failed";',
    });
    expect(result.failures.filter((f) => f.rule === "network-access")).toEqual([]);
  });

  it("network-access: fetch in notes (.md) is fine, and the server-owned module may use it", () => {
    const result = run({ "NOTES.md": "Remember to fetch contacts. See //not-a-url" });
    expect(result.failures.filter((f) => f.rule === "network-access")).toEqual([]);
    expect(highlevelModuleSource({ requestTimeoutMs: 15_000 })).toMatch(/\bfetch\b/);
    expect(run({ "src/lib/highlevel.ts": highlevelModuleSource({ requestTimeoutMs: 15_000 }) }).failures.filter((f) => f.rule === "network-access")).toEqual([]);
  });

  it("unsafe-code: eval, new Function and v-html", () => {
    const result = run({
      "src/e.ts": 'export const r = eval("1");',
      "src/f.ts": 'export const g = new Function("return 1");',
      "src/H.vue": '<template><div v-html="html"></div></template>',
    });
    expect(result.failures.filter((f) => f.rule === "unsafe-code").map((f) => f.path)).toEqual(["src/e.ts", "src/f.ts", "src/H.vue"]);
  });

  it("unsafe-code: innerHTML, outerHTML, insertAdjacentHTML and document.write", () => {
    const files = {
      "src/a.ts": "el.innerHTML = html;",
      "src/b.vue": '<template><div :innerHTML="html"></div></template>',
      "src/c.vue": '<template><div v-bind:innerHTML="html"></div></template>',
      "src/d.ts": "el.outerHTML = html;",
      "src/e.ts": 'el.insertAdjacentHTML("beforeend", html);',
      "src/f.ts": "document.write(html);",
    };
    const result = run(files);
    const flagged = result.failures.filter((f) => f.rule === "unsafe-code");
    expect(flagged.map((f) => f.path)).toEqual(Object.keys(files));
    expect(flagged.every((f) => f.message.includes("writes raw HTML; render text with {{ }} instead."))).toBe(true);
  });

  it("placeholder: TODO, ... and rest-unchanged comments", () => {
    const result = run({
      "src/p1.ts": "// TODO: fetch data\nexport {};",
      "src/p2.ts": "export const a = 1;\n// ...\n",
      "src/P3.vue": "<template><p>x</p><!-- rest of the template unchanged --></template>",
      "src/p4.ts": "/* existing code */\nexport {};",
    });
    expect(result.failures.filter((f) => f.rule === "placeholder").map((f) => f.path)).toEqual([
      "src/p1.ts",
      "src/p2.ts",
      "src/P3.vue",
      "src/p4.ts",
    ]);
  });

  it("placeholder: a todo app and an ellipsis in text are fine", () => {
    expect(run({ "src/todo.ts": 'export const todo = "Searching...";\n// Load todos from storage\nexport const todos: string[] = [];' }).ok).toBe(true);
  });

  it("hard-coded-id: locationId literals, ID params and HighLevel-shaped IDs", () => {
    const result = run({
      "src/h1.ts": 'export const params = { locationId: "abc" };',
      "src/h2.ts": 'export const params = { contactId: "x1y2z3w4v5" };',
      "src/h3.ts": 'export const id = "ocQHyuzHvysMo5N5VsXc";',
    });
    expect(result.failures.filter((f) => f.rule === "hardcoded-id").map((f) => f.path)).toEqual(["src/h1.ts", "src/h2.ts", "src/h3.ts"]);
    expect(run({ "src/ok.ts": 'export const label = "upcomingAppointments";' }).ok).toBe(true);
  });

  it("credential-input: inputs or labels asking for keys, tokens or passwords", () => {
    const result = run({
      "src/K1.vue": '<template><input v-model="apiKey" placeholder="Your API key" /></template>',
      "src/K2.vue": '<template><input type="password" /></template>',
      "src/K3.vue": "<template><label>Access token</label><input /></template>",
    });
    expect(result.failures.filter((f) => f.rule === "credential-input").map((f) => f.path)).toEqual(["src/K1.vue", "src/K2.vue", "src/K3.vue"]);
    expect(run({ "src/S.vue": '<template><input v-model="query" placeholder="Search contacts" /></template>' }).ok).toBe(true);
  });

  it("secret: keys, bearer tokens, JWTs, AWS keys and private keys; the value is never echoed", () => {
    const anthropic = ["sk", "ant", "api03", "Zx9".repeat(8)].join("-");
    const jwt = ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiIxMjM0NTY3ODkwIn0", "c2lnbmF0dXJlc2lnbmF0dXJl"].join(".");
    const aws = "AKIA" + "ABCDEFGHIJKLMNOP";
    const pem = "-----BEGIN " + "RSA PRIVATE KEY-----";
    const bearer = "Bearer " + "abcdefghijklmnopqrstuvwxyz0123";
    const result = run({
      "src/s1.ts": `export const k = "${anthropic}";`,
      "src/s2.ts": `export const t = "${jwt}";`,
      "src/s3.ts": `export const a = "${aws}";`,
      "src/s4.css": `/* ${pem} */`,
      "src/s5.ts": `export const h = "${bearer}";`,
    });
    const secrets = result.failures.filter((f) => f.rule === "secret");
    expect(secrets.map((f) => f.path)).toEqual(["src/s1.ts", "src/s2.ts", "src/s3.ts", "src/s4.css", "src/s5.ts"]);
    for (const f of secrets) {
      for (const value of [anthropic, jwt, aws, pem, bearer]) expect(f.message).not.toContain(value);
    }
  });

  it("only changed files get content checks", () => {
    const files = project({ "src/old.ts": 'export const go = () => fetch("/x");' });
    expect(validateFiles({ files, changed: ["src/App.vue"], limits: LIMITS }).ok).toBe(true);
  });

  it("checkSyntax returns null for a file that compiles", () => {
    expect(checkSyntax("src/App.vue", APP)).toBeNull();
    expect(checkSyntax("src/main.ts", MAIN)).toBeNull();
    expect(checkSyntax("src/readme.md", "# hi")).toBeNull();
  });
});
