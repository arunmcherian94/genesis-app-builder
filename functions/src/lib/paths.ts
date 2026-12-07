// The single path-normalisation function for project files (CLAUDE.md, D20 point 6).
// Every path the model writes, the API stores or the UI shows goes through here;
// nothing else builds or checks file paths.

/** Longest path accepted, in characters. */
export const MAX_PATH_LENGTH = 200;

/** File extensions a project may hold. */
export const ALLOWED_EXTENSIONS = [".vue", ".ts", ".css", ".json", ".md"] as const;

/** The one file allowed outside `src/` (written by the server, never by the model). */
export const MANIFEST_PATH = "app.manifest.json";

/** One segment: letters, digits, dot, underscore, hyphen. No spaces, no unicode, no slashes. */
const SEGMENT = /^[A-Za-z0-9._-]+$/;

export type PathResult = { ok: true; path: string } | { ok: false; reason: string };

const reject = (reason: string): PathResult => ({ ok: false, reason });

/**
 * Checks a project file path and returns it in its canonical form (NFC). Rules:
 * relative; under `src/` (or exactly `app.manifest.json`); letters, digits and
 * `. _ - /` only; no backslash, no empty or `.`/`..` segments, no hidden files
 * (a segment starting with a dot); an allowed extension; at most 200 characters.
 * Case is kept as written; two paths that differ only in case are the caller's
 * to detect, with `pathKey`.
 */
export function normalisePath(input: string): PathResult {
  if (typeof input !== "string" || input.length === 0) return reject("The path is empty.");
  const path = input.normalize("NFC");
  if (path.length > MAX_PATH_LENGTH) return reject(`The path is longer than ${MAX_PATH_LENGTH} characters.`);
  if (path.includes("\\")) return reject("The path contains a backslash.");
  if (path.startsWith("/")) return reject("The path is absolute.");

  const segments = path.split("/");
  for (const segment of segments) {
    if (segment === "") return reject("The path has an empty segment.");
    if (segment === "." || segment === "..") return reject('The path contains "." or "..".');
    if (segment.startsWith(".")) return reject("The path contains a hidden file or folder.");
    if (!SEGMENT.test(segment)) return reject("The path has characters outside letters, digits and . _ - /.");
  }

  if (path !== MANIFEST_PATH && !path.startsWith("src/")) {
    return reject('The path must be under "src/".');
  }
  const last = segments[segments.length - 1] ?? "";
  if (!ALLOWED_EXTENSIONS.some((ext) => last.length > ext.length && last.endsWith(ext))) {
    return reject(`The file extension must be one of ${ALLOWED_EXTENSIONS.join(", ")}.`);
  }
  return { ok: true, path };
}

/** The key to compare paths by when case-only duplicates must collide. */
export function pathKey(path: string): string {
  return path.toLowerCase();
}

/**
 * The Firestore document ID of a file: `encodeURIComponent(path)`. A valid path has
 * only letters, digits, `. _ -` and `/`, so the only change is `/` -> `%2F`: the ID
 * never contains a slash (Firestore forbids it), is reversible with `decodePath`, and
 * is never `.` or `..` because a path always starts with `src/` or is the manifest.
 * The UI shows the `path` field, never this ID.
 */
export function encodePath(path: string): string {
  const result = normalisePath(path);
  if (!result.ok) throw new Error(`Cannot encode an invalid path: ${result.reason}`);
  return encodeURIComponent(result.path);
}

/** Reverses `encodePath`. */
export function decodePath(id: string): string {
  return decodeURIComponent(id);
}
