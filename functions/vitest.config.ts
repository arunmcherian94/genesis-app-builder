import { defineConfig } from "vitest/config";

// Fast unit tests only: no emulator needed (`npm test`).
// Tests that need the Firestore emulator run with `npm run test:rules`
// (see vitest.emulator.config.ts).
export const emulatorTests = [
  "src/lib/tokenBucket.emulator.test.ts",
  "src/oauth/refresh.test.ts",
  "src/oauth/repo.test.ts",
  "src/projects/repo.test.ts",
  "test/rules/**/*.test.ts",
];

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts"],
    exclude: ["node_modules/**", ...emulatorTests],
    environment: "node",
  },
});
