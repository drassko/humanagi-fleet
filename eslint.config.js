// @ts-check
import js from "@eslint/js";
import globals from "globals";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    ignores: [
      "**/dist/**",
      "**/node_modules/**",
      "**/coverage/**",
      "docs/**",
      "workers/**",
      "edge/**",
    ],
  },
  js.configs.recommended,
  {
    files: ["**/*.ts", "**/*.tsx"],
    extends: [tseslint.configs.recommendedTypeChecked],
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
  },
  { files: ["**/*.js", "**/*.mjs"], languageOptions: { globals: globals.node } },
  // One entry point to PostgreSQL (F-03, ADR-0037): only the api's db module and
  // its database tests may import the driver. pg-boss (F-12) stays allowed.
  {
    files: ["**/*.ts", "**/*.tsx"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: [
            { name: "pg", message: "Use services/api/src/db (ADR-0037)." },
            { name: "pg-pool", message: "Use services/api/src/db (ADR-0037)." },
          ],
        },
      ],
    },
  },
  {
    files: ["services/api/src/db/**/*.ts", "services/api/test/db/**/*.ts"],
    rules: { "no-restricted-imports": "off" },
  },
);
