// Copies the generation rules (src/generation/prompts/rules/*.md) into lib/,
// next to the compiled prompt module, which reads them at runtime with a path
// relative to itself. Run by `npm run build` after tsc. Uses only node.
import { copyFileSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const from = `${root}src/generation/prompts/rules`;
const to = `${root}lib/generation/prompts/rules`;

rmSync(to, { recursive: true, force: true }); // no stale rules from a renamed file
mkdirSync(to, { recursive: true });
const names = readdirSync(from).filter((name) => name.endsWith(".md"));
for (const name of names) copyFileSync(`${from}/${name}`, `${to}/${name}`);
console.log(`copy:rules: ${names.length} files -> lib/generation/prompts/rules`);
