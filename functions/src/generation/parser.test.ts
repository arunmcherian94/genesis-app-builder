// Stream marker parser (S6 AC5): one test per case, plus chunk-size invariance.
import { describe, expect, it } from "vitest";

import { createParser, parsePlan, type ParserEvent, type ParseResult } from "./parser.js";

/** Feeds `text` in chunks of `size` characters; returns every event and the result. */
function feed(text: string, size = text.length): { events: ParserEvent[]; result: ParseResult } {
  const parser = createParser();
  const events: ParserEvent[] = [];
  for (let i = 0; i < text.length; i += size) events.push(...parser.push(text.slice(i, i + size)));
  const result = parser.end();
  events.push(...result.events);
  return { events, result };
}

/** Joins consecutive tokens of the same file, so runs with different chunking compare equal. */
function merged(events: ParserEvent[]): ParserEvent[] {
  const out: ParserEvent[] = [];
  for (const e of events) {
    const last = out[out.length - 1];
    if (e.type === "token" && last?.type === "token" && last.path === e.path) {
      out[out.length - 1] = { ...last, text: last.text + e.text };
    } else out.push(e);
  }
  return out;
}

const PLAN = `<plan>
Steps:
- Search contacts as you type
- List upcoming appointments
Files:
- src/App.vue: layout
- src/components/ContactList.vue
APIs:
- contacts.search
- calendars.getEvents
Assumptions:
- Next 7 days of events
</plan>`;

const APP = `<script setup lang="ts">
const tag = "</file>";
</script>
<template>
  <p>{{ tag }}</p>
</template>`;

const LOOM = `Sure, here is the app.
${PLAN}

<file path="src/App.vue">
${APP}
</file>

<file path="src/main.ts">
import { createApp } from "vue";
import App from "./App.vue";
createApp(App).mount("#app");
</file>
<delete path="src/Old.vue"/>
<summary>
A contact dashboard.
</summary>
Thanks!`;

describe("parser", () => {
  it("parses plan, files, delete and summary in order, ignoring text outside markers", () => {
    const { events, result } = feed(LOOM);
    expect(merged(events).map((e) => e.type)).toEqual([
      "plan",
      "file_start",
      "token",
      "file_end",
      "file_start",
      "token",
      "file_end",
      "delete",
      "summary",
    ]);
    expect(result.plan).toEqual({
      steps: ["Search contacts as you type", "List upcoming appointments"],
      files: ["src/App.vue: layout", "src/components/ContactList.vue"],
      apis: ["contacts.search", "calendars.getEvents"],
      assumptions: ["Next 7 days of events"],
      provided: true,
    });
    expect(result.files.map((f) => f.path)).toEqual(["src/App.vue", "src/main.ts"]);
    expect(result.deletes).toEqual(["src/Old.vue"]);
    expect(result.summary).toBe("A contact dashboard.");
    expect(result.refusal).toBeNull();
    expect(result.unclosedFile).toBeNull();
    expect(result.flags).toEqual([]);
  });

  it("strips only the newline after the opening tag and the one before </file>", () => {
    const { result, events } = feed('<file path="src/a.ts">\n\nconst a = 1;\n\n</file>');
    expect(result.files[0]?.content).toBe("\nconst a = 1;\n");
    const end = events.find((e) => e.type === "file_end");
    expect(end).toEqual({ type: "file_end", path: "src/a.ts", bytes: Buffer.byteLength("\nconst a = 1;\n") });
  });

  it("handles CRLF line endings", () => {
    const { result } = feed('<file path="src/a.ts">\r\nconst a = 1;\r\nconst b = 2;\r\n</file>\r\n');
    expect(result.files[0]?.content).toBe("const a = 1;\r\nconst b = 2;");
  });

  it("an empty file closes", () => {
    expect(feed('<file path="src/a.ts">\n</file>').result.files).toEqual([{ path: "src/a.ts", content: "" }]);
  });

  it("tags split across chunks at every position give the same result", () => {
    const whole = feed(LOOM);
    for (let size = 1; size <= 40; size += 1) {
      const split = feed(LOOM, size);
      expect(split.result, `chunk size ${size}`).toEqual(whole.result);
      expect(merged(split.events), `chunk size ${size}`).toEqual(merged(whole.events));
    }
  });

  it("every split point of a two-chunk stream gives the same result", () => {
    const whole = feed(LOOM).result;
    for (let at = 1; at < LOOM.length; at += 1) {
      const parser = createParser();
      parser.push(LOOM.slice(0, at));
      parser.push(LOOM.slice(at));
      expect(parser.end(), `split at ${at}`).toEqual(whole);
    }
  });

  it("tokens never carry marker text", () => {
    for (let size = 1; size <= 12; size += 1) {
      const tokens = feed(LOOM, size)
        .events.filter((e) => e.type === "token")
        .map((e) => (e.type === "token" ? e.text : ""));
      const app = feed(LOOM, size).events.filter((e) => e.type === "token" && e.path === "src/App.vue");
      expect(app.map((e) => (e.type === "token" ? e.text : "")).join("")).toBe(APP);
      for (const t of tokens) expect(t).not.toMatch(/<file path|<\/file>\n|<summary>/);
    }
  });

  it("a literal </file> inside code does not close the file; only one on its own line does", () => {
    const code = 'const s = "</file>";\n  // </file> here\nconst t = `\n</file>x`;';
    const { result } = feed(`<file path="src/a.ts">\n${code}\n  </file>  \n`);
    expect(result.files).toEqual([{ path: "src/a.ts", content: code }]);
    expect(result.files[0]?.content).toContain('"</file>"');
  });

  it("a missing <plan> → plan not provided, flagged, files still parsed", () => {
    const { result, events } = feed('<file path="src/a.ts">\nx\n</file>');
    expect(result.plan).toEqual({ steps: [], files: [], apis: [], assumptions: [], provided: false });
    expect(result.flags).toContain("no-plan");
    expect(result.files).toHaveLength(1);
    expect(events.some((e) => e.type === "plan")).toBe(false);
  });

  it("an unclosed <plan> is not provided and flagged", () => {
    const { result } = feed("<plan>\nSteps:\n- a");
    expect(result.plan.provided).toBe(false);
    expect(result.flags).toEqual(["unclosed-plan", "no-plan"]);
  });

  it("a duplicate path → the later block wins, flagged", () => {
    const text = '<file path="src/a.ts">\nfirst\n</file>\n<file path="src/b.ts">\nb\n</file>\n<file path="src/a.ts">\nsecond\n</file>';
    const { result } = feed(text);
    expect(result.files).toEqual([
      { path: "src/b.ts", content: "b" },
      { path: "src/a.ts", content: "second" },
    ]);
    expect(result.flags).toContain("duplicate-path:src/a.ts");
  });

  it("a delete after a write of the same path wins, flagged", () => {
    const { result } = feed('<file path="src/a.ts">\nx\n</file>\n<delete path="src/a.ts" />');
    expect(result.files).toEqual([]);
    expect(result.deletes).toEqual(["src/a.ts"]);
    expect(result.flags).toContain("duplicate-path:src/a.ts");
  });

  it("a cut-off stream drops the unclosed file and reports it", () => {
    const { result, events } = feed(`${PLAN}\n<file path="src/a.ts">\nok\n</file>\n<file path="src/b.ts">\nconst half = `);
    expect(result.files.map((f) => f.path)).toEqual(["src/a.ts"]);
    expect(result.unclosedFile).toBe("src/b.ts");
    expect(result.flags).toContain("unclosed-file:src/b.ts");
    expect(events.filter((e) => e.type === "file_end").map((e) => e.path)).toEqual(["src/a.ts"]);
  });

  it("a cut-off stream inside a half-written </file> is still unclosed", () => {
    const { result } = feed('<file path="src/a.ts">\nx\n</fi');
    expect(result.unclosedFile).toBe("src/a.ts");
    expect(result.files).toEqual([]);
  });

  it("a </file> on the very last line, with no newline, closes at end()", () => {
    const { result, events } = feed('<file path="src/a.ts">\nx\n</file>');
    expect(result.files).toEqual([{ path: "src/a.ts", content: "x" }]);
    expect(result.events.map((e) => e.type)).toEqual(["file_end"]);
    expect(events.filter((e) => e.type === "file_end")).toHaveLength(1);
  });

  it("<refuse> → refusal set, files before and after it discarded", () => {
    const text = `${PLAN}<file path="src/a.ts">\nx\n</file>\n<refuse reason="Not an app request."/>\n<file path="src/b.ts">\ny\n</file>`;
    const { result, events } = feed(text);
    expect(result.refusal).toEqual({ reason: "Not an app request.", example: null });
    expect(result.files).toEqual([]);
    expect(result.deletes).toEqual([]);
    expect(events[events.length - 1]).toEqual({ type: "refuse", reason: "Not an app request.", example: null });
    expect(events.some((e) => e.type === "file_start" && e.path === "src/b.ts")).toBe(false);
  });

  it("<refuse>reason</refuse> works too, also split across chunks", () => {
    for (const size of [1, 3, 100]) {
      expect(feed("<refuse>\nI can only build apps.\n</refuse>", size).result.refusal).toEqual({
        reason: "I can only build apps.",
        example: null,
      });
    }
  });

  it("<refuse> reads the example prompt, in either quote style and split across chunks", () => {
    const text = `<refuse reason="React isn't available in Genesis." example='Build a contact list in Vue with search'/>`;
    for (const size of [1, 7, 500]) {
      const { result, events } = feed(text, size);
      const refusal = { reason: "React isn't available in Genesis.", example: "Build a contact list in Vue with search" };
      expect(result.refusal).toEqual(refusal);
      expect(events).toEqual([{ type: "refuse", ...refusal }]);
    }
  });

  it("<refuse example=...>reason</refuse> keeps the example; a blank example is null", () => {
    expect(feed('<refuse example="Build a contact list">\nNot an app.\n</refuse>', 2).result.refusal).toEqual({
      reason: "Not an app.",
      example: "Build a contact list",
    });
    expect(feed('<refuse reason="No." example="  "/>').result.refusal).toEqual({ reason: "No.", example: null });
  });

  it("ignores lookalike tags and markers without a path", () => {
    const { result } = feed('<planet> <files> <file> <delete/> a < b <file path="">\n</file>');
    expect(result.files).toEqual([]);
    expect(result.flags).toEqual(["marker-without-path:file", "marker-without-path:delete", "marker-without-path:file", "no-plan"]);
  });

  it("returns paths as written, with single or double quotes", () => {
    const { result } = feed("<file path='../x.ts'>\na\n</file>\n<delete path=\"/abs.ts\"/>");
    expect(result.files[0]?.path).toBe("../x.ts");
    expect(result.deletes).toEqual(["/abs.ts"]);
  });
});

describe("parsePlan", () => {
  it("is tolerant of heading and bullet styles", () => {
    const plan = parsePlan(`Show contacts first
## **Files**
* src/App.vue
1. src/main.ts
**APIs:** contacts.search
Notes:
- ignored
Assumptions: none needed
• sandbox has data`);
    expect(plan).toEqual({
      steps: ["Show contacts first"],
      files: ["src/App.vue", "src/main.ts"],
      apis: ["contacts.search"],
      assumptions: ["none needed", "sandbox has data"],
      provided: true,
    });
  });
});
