// ESLint flat config: typescript-eslint recommended rules (D31).
import js from "@eslint/js";
import { defineConfig } from "eslint/config";
import globals from "globals";
import tseslint from "typescript-eslint";

export default defineConfig(
  // src/generated/** is written by openapi-typescript; never linted or hand-edited.
  { ignores: ["lib/", "node_modules/", "src/generated/"] },
  js.configs.recommended,
  tseslint.configs.recommended,
  {
    languageOptions: {
      globals: globals.node,
    },
  },
);
