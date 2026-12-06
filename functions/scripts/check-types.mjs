// Fails when a committed generated API types file differs from what openapi.yaml
// produces. Uses only node and openapi-typescript. Run: npm run check:types
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const root = fileURLToPath(new URL("..", import.meta.url));
const bin = join(root, "node_modules", ".bin", "openapi-typescript");
const targets = ["src/generated/api.ts", "../frontend/src/generated/api.ts"];

const tmp = mkdtempSync(join(tmpdir(), "genesis-types-"));
let stale = false;
try {
  const fresh = join(tmp, "api.ts");
  const res = spawnSync(bin, ["openapi.yaml", "-o", fresh], { cwd: root, encoding: "utf8" });
  if (res.status !== 0) {
    console.error(`check:types: openapi-typescript failed\n${res.stderr || res.stdout}`);
    process.exit(2);
  }
  const expected = readFileSync(fresh, "utf8");
  for (const target of targets) {
    let actual = null;
    try {
      actual = readFileSync(join(root, target), "utf8");
    } catch {
      // a missing file counts as stale
    }
    if (actual !== expected) {
      stale = true;
      console.error(`check:types: ${target} is out of date with openapi.yaml`);
    }
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
if (stale) {
  console.error("Run: npm --prefix functions run gen:types");
  process.exit(1);
}
console.log("check:types: generated types are up to date");
