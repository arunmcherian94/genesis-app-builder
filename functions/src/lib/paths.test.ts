// The single path function: every rejection and the ID round trip (S6 AC7).
import { describe, expect, it } from "vitest";

import { decodePath, encodePath, MAX_PATH_LENGTH, normalisePath, pathKey } from "./paths.js";

describe("normalisePath", () => {
  it.each(["src/App.vue", "src/main.ts", "src/components/ContactList.vue", "src/style.css", "src/data/seed.json", "app.manifest.json"])(
    "accepts %s",
    (path) => {
      expect(normalisePath(path)).toEqual({ ok: true, path });
    },
  );

  it.each([
    ["empty", ""],
    ["absolute", "/src/App.vue"],
    ["parent segment", "src/../secrets.ts"],
    ["leading ..", "../src/App.vue"],
    ["dot segment", "src/./App.vue"],
    ["backslash", "src\\App.vue"],
    ["empty segment", "src//App.vue"],
    ["trailing slash", "src/components/"],
    ["hidden file", "src/.env.ts"],
    ["hidden folder", "src/.git/config.json"],
    ["outside src", "lib/helper.ts"],
    ["root file other than the manifest", "package.json"],
    ["unknown extension", "src/logo.png"],
    ["no extension", "src/README"],
    ["extension only", "src/.vue"],
    ["space", "src/My File.vue"],
    ["unicode letter", "src/café.vue"],
    ["percent", "src/a%2Fb.ts"],
    ["colon", "src/a:b.ts"],
    ["too long", `src/${"a".repeat(MAX_PATH_LENGTH)}.ts`],
  ])("rejects %s", (_name, path) => {
    const result = normalisePath(path);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason.length).toBeGreaterThan(0);
  });

  it("accepts a path of exactly the maximum length", () => {
    const path = `src/${"a".repeat(MAX_PATH_LENGTH - "src/.ts".length)}.ts`;
    expect(path).toHaveLength(MAX_PATH_LENGTH);
    expect(normalisePath(path).ok).toBe(true);
  });

  it("keeps case as written; pathKey makes case-only duplicates collide", () => {
    expect(normalisePath("src/app.vue")).toEqual({ ok: true, path: "src/app.vue" });
    expect(pathKey("src/App.vue")).toBe(pathKey("src/app.vue"));
  });
});

describe("encodePath / decodePath", () => {
  it("never contains a slash and is not . or ..", () => {
    for (const path of ["src/App.vue", "src/components/deep/List.vue", "app.manifest.json"]) {
      const id = encodePath(path);
      expect(id).not.toContain("/");
      expect(id).not.toBe(".");
      expect(id).not.toBe("..");
    }
  });

  it("round trips", () => {
    for (const path of ["src/App.vue", "src/components/deep/List.vue", "src/a_b-c.1.ts", "app.manifest.json"]) {
      expect(decodePath(encodePath(path))).toBe(path);
    }
  });

  it("gives different IDs to different paths", () => {
    expect(encodePath("src/a/b.ts")).not.toBe(encodePath("src/a_b.ts"));
  });

  it("refuses an invalid path", () => {
    expect(() => encodePath("../x.ts")).toThrow(/invalid path/);
  });
});
