// Manifest scan (S6 AC9, AC11): functions the code calls and their scopes.
import { describe, expect, it } from "vitest";

import { buildManifest, manifestJson, scanHighLevelUsage } from "./manifest.js";

const APP = `<script setup lang="ts">
import { ref } from "vue";
import { contacts, calendars as cal, HighLevelError, type Page } from "./lib/highlevel";
const list = ref([]);
async function load() {
  const page = await contacts.search({ query: "a" });
  const events = await cal.getEvents({ calendarId: "x", startTime: 1, endTime: 2 });
}
</script>
<template><button @click="contacts.get({ contactId: id })">Open</button></template>`;

const WIDGET = `import * as hl from "../lib/highlevel.ts";
const contacts = [];
contacts.push(1); // a local array, not the module
export const load = () => hl.conversations.search({});`;

describe("scanHighLevelUsage", () => {
  it("finds calls through named, aliased and namespace imports, template included", () => {
    const usage = scanHighLevelUsage({ "src/App.vue": APP, "src/components/Widget.ts": WIDGET });
    expect(usage.calls.map((c) => `${c.path} ${c.name}`).sort()).toEqual([
      "src/App.vue calendars.getEvents",
      "src/App.vue contacts.get",
      "src/App.vue contacts.search",
      "src/components/Widget.ts conversations.search",
    ]);
    expect(usage.unknownImports).toEqual([]);
  });

  it("counts references that are passed around, not only direct calls", () => {
    const usage = scanHighLevelUsage({
      "src/a.ts":
        'import { contacts } from "./lib/highlevel";\nloadMore(contacts.search);\nfetchOne().then(contacts.get);',
    });
    expect(usage.calls.map((c) => c.name)).toEqual(["contacts.search", "contacts.get"]);
  });

  it("ignores same-named locals that aren't imported from the module", () => {
    const usage = scanHighLevelUsage({ "src/a.ts": "const contacts = [];\ncontacts.search(1);\ncontacts.push(2);" });
    expect(usage.calls).toEqual([]);
  });

  it("reports unknown functions and unknown imports as written", () => {
    const usage = scanHighLevelUsage({
      "src/a.ts": 'import { contacts, invoices } from "./lib/highlevel";\ncontacts.delete({});\ninvoices.list();',
    });
    expect(usage.calls.map((c) => c.name)).toEqual(["contacts.delete"]);
    expect(usage.unknownImports).toEqual([{ path: "src/a.ts", name: "invoices" }]);
  });

  it("skips the module itself, other file types and files that don't parse", () => {
    const usage = scanHighLevelUsage({
      "src/lib/highlevel.ts": "export const contacts = { search() {} };",
      "src/style.css": "a { color: red }",
      "src/broken.ts": 'import { contacts } from "./lib/highlevel"; contacts.search(',
    });
    expect(usage.calls).toEqual([]);
  });
});

describe("buildManifest / manifestJson", () => {
  it("lists known functions and their scopes, sorted and unique", () => {
    const files = new Map([
      ["src/App.vue", APP],
      ["src/components/Widget.ts", WIDGET],
      ["src/b.ts", 'import { contacts } from "./lib/highlevel";\ncontacts.search();\ncontacts.delete();'],
    ]);
    const manifest = buildManifest(files);
    expect(manifest).toEqual({
      functions: ["calendars.getEvents", "contacts.get", "contacts.search", "conversations.search"],
      scopes: ["calendars/events.readonly", "contacts.readonly", "conversations.readonly"],
    });
    expect(manifestJson(manifest)).toBe(
      `{
  "version": 1,
  "functions": [
    "calendars.getEvents",
    "contacts.get",
    "contacts.search",
    "conversations.search"
  ],
  "scopes": [
    "calendars/events.readonly",
    "contacts.readonly",
    "conversations.readonly"
  ]
}
`,
    );
  });

  it("a project with no HighLevel calls has an empty manifest", () => {
    expect(buildManifest({ "src/main.ts": 'import { createApp } from "vue";' })).toEqual({ functions: [], scopes: [] });
  });
});
