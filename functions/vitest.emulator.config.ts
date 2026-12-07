import { defineConfig } from "vitest/config";

import { emulatorTests } from "./vitest.config.js";

// Tests that run against the Firestore emulator (rules, *.emulator.test.ts and the OAuth and projects repos).
// Started by `npm run test:rules`, which wraps vitest in
// `firebase emulators:exec` so FIRESTORE_EMULATOR_HOST is set.
// The emulator needs Java on PATH.
export default defineConfig({
  test: {
    include: emulatorTests,
    environment: "node",
    // The files share one emulator project; run them one after the other.
    fileParallelism: false,
    testTimeout: 20_000,
  },
});
