// Incremental parser for the model's streamed text markers (D9, S6 AC5).
//
// The model answers with plain text holding these markers; anything outside
// them is ignored:
//
//   <plan> ... </plan>            the plan, in the format of `parsePlan` below
//   <file path="src/App.vue">     a whole file; the content starts on the next
//   ...                           line and ends at a line holding only
//   </file>                       `</file>` (a `</file>` anywhere else is code)
//   <delete path="src/Old.vue"/>  removes a file
//   <summary> ... </summary>      a short summary for the chat
//   <refuse reason="..." example="..."/>
//                                 the model declines, with an example prompt
//                                 it could build (or <refuse>reason</refuse>;
//                                 `example` is optional in both forms)
//
// `push(chunk)` takes the stream in pieces of any size, split anywhere (inside
// a tag, inside `</file>`, inside a "\r\n"), and returns the events it can
// already be sure of. File content streams out as `token` events and never
// carries any part of a marker. `end()` flushes and returns the result.
//
// Paths are returned as written: the validator checks them.
import type { components } from "../generated/api.js";

export type GenerationPlan = components["schemas"]["GenerationPlan"];

export type ParserEvent =
  | { type: "plan"; plan: GenerationPlan }
  | { type: "file_start"; path: string }
  | { type: "token"; path: string; text: string }
  | { type: "file_end"; path: string; bytes: number }
  | { type: "delete"; path: string }
  | { type: "summary"; text: string }
  | { type: "refuse"; reason: string; example: string | null };

export interface ParsedFile {
  path: string;
  content: string;
}

/** Why the model declined, and the example prompt it offered instead (null when it gave none). */
export interface Refusal {
  reason: string;
  example: string | null;
}

export interface ParseResult {
  /** `provided: false` (and empty lists) when no closed `<plan>` block arrived. */
  plan: GenerationPlan;
  /** Closed files, in the order of their last block; empty after a refusal. */
  files: ParsedFile[];
  /** Deleted paths, in the order of their last marker; empty after a refusal. */
  deletes: string[];
  summary: string | null;
  refusal: Refusal | null;
  /** Path of a file still open when the stream ended; its content is dropped. */
  unclosedFile: string | null;
  /**
   * Guardrail flags for the run record and logs, as `code` or `code:path`:
   * no-plan, unclosed-plan, duplicate-plan, duplicate-summary, unclosed-summary,
   * duplicate-path:<path>, unclosed-file:<path>, marker-without-path:<tag>.
   */
  flags: string[];
  /** Events produced by `end()` itself (e.g. a `</file>` on the very last line). */
  events: ParserEvent[];
}

export interface StreamParser {
  push(chunk: string): ParserEvent[];
  end(): ParseResult;
}

export const NO_PLAN: GenerationPlan = { steps: [], files: [], apis: [], assumptions: [], provided: false };

const MARKERS = ["plan", "file", "delete", "summary", "refuse"] as const;
type Marker = (typeof MARKERS)[number];

/** Longest opening tag we wait for; a longer "tag" is treated as plain text. */
const MAX_TAG_LENGTH = 512;

const CLOSE_FILE = "</file>";

type Block = "plan" | "summary" | "refuse";

type State =
  | { kind: "outside" }
  | {
      kind: "block";
      block: Block;
      text: string;
      /** The opening `<refuse>` tag's `example`, for the block form. */
      example?: string | null;
    }
  | {
      kind: "file";
      path: string;
      content: string;
      /** The opening tag's newline hasn't been seen or stripped yet. */
      leading: boolean;
      /** The buffer starts at the start of a line of the file. */
      lineStart: boolean;
      /** Newline ending the last emitted line; dropped if the next line closes the file. */
      pendingNewline: string;
    }
  | { kind: "refused" };

type Change = { kind: "file"; content: string } | { kind: "delete" };

/** Index of the `>` ending the tag that starts at 0, skipping quoted values; -1 if not there yet. */
function tagEnd(buf: string): number {
  let quote: string | null = null;
  for (let i = 1; i < buf.length; i += 1) {
    const c = buf[i];
    if (quote !== null) {
      if (c === quote) quote = null;
    } else if (c === '"' || c === "'") {
      quote = c;
    } else if (c === ">") {
      return i;
    }
  }
  return -1;
}

/** The attribute's value (double or single quotes), or null when absent. */
function attribute(tag: string, name: string): string | null {
  const match = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`).exec(tag);
  if (match === null) return null;
  return match[1] ?? match[2] ?? "";
}

/** True when the line (without its newline) is a closing `</file>` line. */
function isCloseLine(line: string): boolean {
  return /^[ \t]*<\/file>[ \t\r]*$/.test(line);
}

/** True when more text could still turn this partial line into a closing line. */
function couldBecomeCloseLine(partial: string): boolean {
  const rest = partial.replace(/^[ \t]*/, "");
  if (CLOSE_FILE.startsWith(rest)) return true;
  return rest.startsWith(CLOSE_FILE) && /^[ \t\r]*$/.test(rest.slice(CLOSE_FILE.length));
}

/**
 * Parses the inside of a `<plan>` block. The rules prompt asks for:
 *
 *   Steps:
 *   - one bullet per step
 *   Files:
 *   - src/App.vue: what it holds
 *   APIs:
 *   - contacts.search
 *   Assumptions:
 *   - one bullet per assumption
 *
 * Tolerant: headings in any case, with or without a colon, `#` or `**`
 * around them, and text after the colon counts as an item; bullets may be
 * `-`, `*`, `•` or `1.`; lines before any heading are steps; unknown headings
 * and their items are ignored; blank lines are skipped.
 */
export function parsePlan(text: string): GenerationPlan {
  const plan: GenerationPlan = { steps: [], files: [], apis: [], assumptions: [], provided: true };
  const sections: Record<string, keyof Omit<GenerationPlan, "provided">> = {
    steps: "steps",
    step: "steps",
    files: "files",
    file: "files",
    apis: "apis",
    api: "apis",
    "highlevel apis": "apis",
    functions: "apis",
    assumptions: "assumptions",
    assumption: "assumptions",
  };
  let current: keyof Omit<GenerationPlan, "provided"> | null = "steps";
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "") continue;
    const bullet = /^(?:[-*•]|\d+[.)])\s+(.*)$/.exec(line);
    if (bullet === null) {
      const marked = /^#+\s*/.test(line);
      const clean = line.replace(/^#+\s*/, "").replace(/\*\*/g, "").trim();
      const heading = /^([A-Za-z][A-Za-z ]*?)\s*(?::\s*(.*))?$/.exec(clean);
      const name = heading?.[1]?.toLowerCase();
      const inline = heading?.[2]?.trim() ?? "";
      const hasColon = heading !== null && clean.includes(":");
      if (heading !== null && name !== undefined && name in sections) {
        current = sections[name] ?? null;
        if (current !== null && inline !== "") plan[current].push(inline);
        continue;
      }
      if (marked || (hasColon && inline === "")) {
        current = null; // an unknown heading: skip its items
        continue;
      }
    }
    if (current === null) continue;
    const item = (bullet?.[1] ?? line).trim();
    if (item !== "") plan[current].push(item);
  }
  return plan;
}

export function createParser(): StreamParser {
  let buf = "";
  let state: State = { kind: "outside" };
  let plan: GenerationPlan | null = null;
  let summary: string | null = null;
  let refusal: Refusal | null = null;
  const changes = new Map<string, Change>();
  const flags: string[] = [];

  function setChange(path: string, change: Change): void {
    if (changes.has(path)) {
      flags.push(`duplicate-path:${path}`);
      changes.delete(path); // re-insert so the order follows the last block
    }
    changes.set(path, change);
  }

  function refuse(reason: string, example: string | null, events: ParserEvent[]): void {
    const cleanExample = example?.trim() ?? "";
    refusal = { reason: reason.trim(), example: cleanExample === "" ? null : cleanExample };
    events.push({ type: "refuse", reason: refusal.reason, example: refusal.example });
    state = { kind: "refused" };
    buf = "";
  }

  function closeBlock(block: Block, text: string, example: string | null, events: ParserEvent[]): void {
    if (block === "plan") {
      if (plan !== null) {
        flags.push("duplicate-plan");
        return;
      }
      plan = parsePlan(text);
      events.push({ type: "plan", plan });
    } else if (block === "summary") {
      if (summary !== null) flags.push("duplicate-summary");
      summary = text.trim();
      events.push({ type: "summary", text: summary });
    } else {
      refuse(text, example, events);
    }
  }

  /** Outside any marker: skip text up to the next marker. Returns false when it must wait for more input. */
  function stepOutside(events: ParserEvent[]): boolean {
    const lt = buf.indexOf("<");
    if (lt === -1) {
      buf = "";
      return false;
    }
    buf = buf.slice(lt);
    const nameMatch = /^<([a-z]*)/.exec(buf);
    const name = nameMatch?.[1] ?? "";
    if (name.length === buf.length - 1) {
      // Only "<" plus letters so far: wait if it could still become a marker.
      if (MARKERS.some((m) => m.startsWith(name))) return false;
      buf = buf.slice(1);
      return true;
    }
    const next = buf[name.length + 1] ?? "";
    if (!(MARKERS as readonly string[]).includes(name) || !/[\s/>]/.test(next)) {
      buf = buf.slice(1);
      return true;
    }
    const end = tagEnd(buf);
    if (end === -1) {
      if (buf.length < MAX_TAG_LENGTH) return false;
      buf = buf.slice(1);
      return true;
    }
    const tag = buf.slice(0, end + 1);
    buf = buf.slice(end + 1);
    openMarker(name as Marker, tag, events);
    return true;
  }

  function openMarker(name: Marker, tag: string, events: ParserEvent[]): void {
    const selfClosing = /\/\s*>$/.test(tag);
    switch (name) {
      case "plan":
      case "summary":
        if (!selfClosing) state = { kind: "block", block: name, text: "" };
        return;
      case "refuse": {
        const reason = attribute(tag, "reason");
        const example = attribute(tag, "example");
        if (reason !== null || selfClosing) refuse(reason ?? "", example, events);
        else state = { kind: "block", block: "refuse", text: "", example };
        return;
      }
      case "delete": {
        const path = attribute(tag, "path");
        if (path === null || path === "") {
          flags.push("marker-without-path:delete");
          return;
        }
        setChange(path, { kind: "delete" });
        events.push({ type: "delete", path });
        return;
      }
      case "file": {
        const path = attribute(tag, "path");
        if (path === null || path === "" || selfClosing) {
          flags.push("marker-without-path:file");
          return;
        }
        state = { kind: "file", path, content: "", leading: true, lineStart: true, pendingNewline: "" };
        events.push({ type: "file_start", path });
        return;
      }
    }
  }

  /** Inside plan/summary/refuse: collect text up to the closing tag. */
  function stepBlock(s: Extract<State, { kind: "block" }>, events: ParserEvent[]): boolean {
    const close = `</${s.block}>`;
    const at = buf.indexOf(close);
    if (at === -1) {
      // Keep a tail that could be the start of the closing tag.
      const keep = Math.min(buf.length, close.length - 1);
      s.text += buf.slice(0, buf.length - keep);
      buf = buf.slice(buf.length - keep);
      return false;
    }
    s.text += buf.slice(0, at);
    buf = buf.slice(at + close.length);
    state = { kind: "outside" };
    closeBlock(s.block, s.text, s.example ?? null, events);
    return true;
  }

  /** Inside a file: stream content, holding back anything that could still be the closing line. */
  function stepFile(s: Extract<State, { kind: "file" }>, events: ParserEvent[], final: boolean): boolean {
    let out = "";
    const emit = (text: string): void => {
      out += text;
      s.content += text;
    };
    const flush = (): void => {
      if (out !== "") events.push({ type: "token", path: s.path, text: out });
      out = "";
    };

    if (s.leading) {
      if (buf === "" || (buf === "\r" && !final)) return false;
      if (buf.startsWith("\r\n")) buf = buf.slice(2);
      else if (buf.startsWith("\n")) buf = buf.slice(1);
      s.leading = false;
    }

    for (;;) {
      if (buf === "") {
        flush();
        return false;
      }
      if (!s.lineStart) {
        // Mid-line: the rest of this line is content.
        const nl = buf.indexOf("\n");
        if (nl === -1) {
          const hold = buf.endsWith("\r") && !final ? 1 : 0;
          emit(buf.slice(0, buf.length - hold));
          buf = buf.slice(buf.length - hold);
          flush();
          return false;
        }
        const cr = nl > 0 && buf[nl - 1] === "\r" ? 1 : 0;
        emit(buf.slice(0, nl - cr));
        s.pendingNewline = buf.slice(nl - cr, nl + 1);
        buf = buf.slice(nl + 1);
        s.lineStart = true;
        continue;
      }
      const nl = buf.indexOf("\n");
      const line = nl === -1 ? buf : buf.slice(0, nl);
      if (nl === -1 && !final) {
        if (couldBecomeCloseLine(line)) {
          flush();
          return false;
        }
        emit(s.pendingNewline);
        s.pendingNewline = "";
        s.lineStart = false;
        continue;
      }
      if (isCloseLine(line)) {
        flush();
        buf = nl === -1 ? "" : buf.slice(nl + 1);
        const bytes = Buffer.byteLength(s.content, "utf8");
        setChange(s.path, { kind: "file", content: s.content });
        events.push({ type: "file_end", path: s.path, bytes });
        state = { kind: "outside" };
        return true;
      }
      // A content line: emit it, keep its newline pending.
      emit(s.pendingNewline);
      s.pendingNewline = "";
      s.lineStart = false;
    }
  }

  function run(final: boolean): ParserEvent[] {
    const events: ParserEvent[] = [];
    for (;;) {
      const s = state;
      let progressed: boolean;
      if (s.kind === "refused") {
        buf = "";
        progressed = false;
      } else if (s.kind === "outside") progressed = stepOutside(events);
      else if (s.kind === "block") progressed = stepBlock(s, events);
      else progressed = stepFile(s, events, final);
      if (!progressed) return events;
    }
  }

  return {
    push(chunk: string): ParserEvent[] {
      if (state.kind === "refused") return [];
      buf += chunk;
      return run(false);
    },

    end(): ParseResult {
      const events = state.kind === "refused" ? [] : run(true);
      let unclosedFile: string | null = null;
      const s = state as State;
      if (s.kind === "file") {
        unclosedFile = s.path;
        flags.push(`unclosed-file:${s.path}`);
      } else if (s.kind === "block") {
        const text = s.text + buf;
        if (s.block === "plan") flags.push("unclosed-plan");
        else if (s.block === "summary") {
          flags.push("unclosed-summary");
          if (summary !== null) flags.push("duplicate-summary");
          summary = text.trim();
        } else refuse(text, s.example ?? null, events);
      }
      buf = "";
      if (plan === null) flags.push("no-plan");

      const files: ParsedFile[] = [];
      const deletes: string[] = [];
      if (refusal === null) {
        for (const [path, change] of changes) {
          if (change.kind === "file") files.push({ path, content: change.content });
          else deletes.push(path);
        }
      }
      return {
        plan: plan ?? { ...NO_PLAN },
        files,
        deletes,
        summary,
        refusal,
        unclosedFile,
        flags,
        events,
      };
    },
  };
}
