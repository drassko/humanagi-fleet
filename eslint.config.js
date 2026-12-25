// @ts-check
import { builtinModules } from "node:module";
import js from "@eslint/js";
import globals from "globals";
import betterTailwind from "eslint-plugin-better-tailwindcss";
import tseslint from "typescript-eslint";

// One entry point to PostgreSQL (F-03, ADR-0037; @humanagi/db since F-08, ADR-0044).
const PG_PATHS = [
  { name: "pg", message: "Use @humanagi/db (ADR-0037, ADR-0044)." },
  { name: "pg-pool", message: "Use @humanagi/db (ADR-0037, ADR-0044)." },
];
const BROWSER_SAFE =
  "@humanagi/shared/access is imported by the browser: no Node modules, pino or TypeBox (F-02).";

// Design-system colour rules (F-01, rules 21 and 22, ADR-0038).
const RESERVED_COLOUR_MESSAGE =
  "Reserved status/severity colour (rule 22): use a treatment from src/reserved/tones.ts.";
const COLOUR_LITERAL = [
  {
    // A hex colour: # and 3, 4, 6 or 8 hex digits at a word boundary.
    selector:
      "Literal[value=/#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})\\b/], TemplateElement[value.raw=/#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})\\b/]",
    message: "Use a design token (rule 21), not a raw colour.",
  },
  {
    selector:
      "Literal[value=/\\b(?:rgba?|hsla?|oklch|color-mix)\\(/], TemplateElement[value.raw=/\\b(?:rgba?|hsla?|oklch|color-mix)\\(/]",
    message: "Use a design token (rule 21), not a colour function.",
  },
];
const RESERVED_LITERAL = {
  selector:
    "Literal[value=/--status-|--sev-|-hf-status-|-hf-sev-/], TemplateElement[value.raw=/--status-|--sev-|-hf-status-|-hf-sev-/]",
  message: RESERVED_COLOUR_MESSAGE,
};
// Spacing utilities must sit on the token steps 0, 1, 2, 3, 4, 6, 8, 12 (0–48 px).
const SPACING =
  "(?:p|px|py|pt|pr|pb|pl|ps|pe|m|mx|my|mt|mr|mb|ml|ms|me|gap|gap-x|gap-y|space-x|space-y)";
const TOKEN_UTILITY =
  "(?:bg|text|border|ring|outline|fill|stroke|shadow|rounded(?:-[a-z]+)?|p|px|py|pt|pr|pb|pl|ps|pe|m|mx|my|mt|mr|mb|ml|ms|me|gap|gap-x|gap-y|space-x|space-y|font|leading|tracking|decoration)";
const BASE_UI_VARS =
  "(?:anchor-width|anchor-height|available-width|available-height|transform-origin)";
const CLASS_RESTRICTIONS = [
  {
    // An arbitrary value in a utility that carries a design token (colour, spacing,
    // type, radius, shadow), after the last variant. Arbitrary variants such as
    // data-[size=sm]: stay allowed, and so do layout and size values such as grid
    // templates and calc() sizes, which carry no design value (F-01 phase 4).
    pattern: `^(?:.*:)?-?${TOKEN_UTILITY}-(?:\\[[^\\]]*\\]|\\([^)]*\\))(?:/[0-9]+)?$`,
    message: "No arbitrary values (rule 21): use a theme name.",
  },
  {
    // An arbitrary variable in any utility; Base UI's positioning variables are the one allowed set.
    pattern: `^(?:.*:)?-?[a-z0-9-]*\\((?!--${BASE_UI_VARS}\\))[^)]*\\)$`,
    message: "No arbitrary variables (rule 21): use a theme name.",
  },
  {
    pattern: "^(?:.*:)?(?:bg|text|border|ring|outline|fill|stroke)-hf-[a-z0-9-]+/[0-9]+$",
    message: "No opacity modifiers on colours: each colour pair must be registered for contrast.",
  },
  {
    pattern: `^(?:.*:)?-?${SPACING}-(?!(?:0|1|2|3|4|6|8|12)$)[0-9.]+$`,
    message: "Spacing must be on the token steps 0, 1, 2, 3, 4, 6, 8 or 12 (CLAUDE.md §20.3).",
  },
];
const RESERVED_CLASS = { pattern: "-hf-(?:status|sev)-", message: RESERVED_COLOUR_MESSAGE };

// The audit write path stays in services/api/src/db (F-05, Technical Plan §5):
// the audit functions and the actor settings appear in SQL nowhere else.
const AUDIT_SQL =
  "/\\b(platform_)?audit_(append|record_status|open_tenant_chain)\\b|set_config\\('app\\./";
const AUDIT_SQL_MESSAGE = "Audit writes go through @humanagi/db (F-05, ADR-0044).";
const AUDIT_SQL_LITERAL = [
  { selector: `Literal[value=${AUDIT_SQL}]`, message: AUDIT_SQL_MESSAGE },
  { selector: `TemplateElement[value.raw=${AUDIT_SQL}]`, message: AUDIT_SQL_MESSAGE },
];
const AUDIT_EXEMPT = {
  selector: "Property[key.name='auditExempt']",
  message:
    "auditExempt is only for the anchor runner, the verifier, test fixtures and @humanagi/db's named writers (F-05, ADR-0044).",
};

export default tseslint.config(
  {
    ignores: [
      "**/dist/**",
      "**/node_modules/**",
      "**/coverage/**",
      "**/storybook-static/**",
      "**/playwright-report/**",
      "**/test-results/**",
      "docs/**",
      "workers/**",
      "edge/**",
      "packages/proto/gen/**",
      "**/.venv/**",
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
  // its database tests may import the driver.
  {
    files: ["**/*.ts", "**/*.tsx"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: PG_PATHS,
        },
      ],
    },
  },
  {
    files: ["services/api/src/db/**/*.ts", "services/api/test/**/*.ts", "packages/db/src/**/*.ts"],
    rules: { "no-restricted-imports": "off" },
  },
  // The access contract is imported by the browser (F-02): no Node modules, no
  // logger, no TypeBox (its first check probes `new Function`, which the
  // console's Content Security Policy reports). A file-scoped rule replaces the
  // global one, so the pg paths are repeated.
  {
    files: [
      "packages/shared/src/access/**/*.ts",
      // The browser-safe live-event module (F-09).
      "packages/shared/src/live/{events,bus,memory,index}.ts",
      // F-12: the stored-file constants the console imports.
      "packages/shared/src/files.ts",
      // F-13: the PCD header reader the console runs before an upload.
      "packages/shared/src/maps/pcd-header.ts",
      // F-14a: the path breaks and the map rule the console runs on live positions.
      "packages/shared/src/maps/path.ts",
      "packages/shared/src/maps/map-rule.ts",
      // F-14b: the history types and limits the console reads; the derivations the api runs.
      "packages/shared/src/history/*.ts",
    ],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: [...PG_PATHS, ...builtinModules.map((name) => ({ name, message: BROWSER_SAFE }))],
          patterns: [
            { group: ["node:*", "pino", "pino/*", "typebox", "typebox/*"], message: BROWSER_SAFE },
          ],
        },
      ],
    },
  },
  // The console never loads TypeBox or the server-only schema (F-02).
  {
    files: ["apps/console/src/**/*.{ts,tsx}"],
    ignores: ["**/*.test.{ts,tsx}"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: [
            ...PG_PATHS,
            {
              name: "@humanagi/shared/maps",
              message:
                "The map graph checks are server-only (ajv compiles with new Function, which the console's Content Security Policy forbids); the console imports @humanagi/shared/maps/pcd-header (F-13).",
            },
          ],
          patterns: [
            {
              group: [
                "typebox",
                "typebox/*",
                "@humanagi/shared/access-schema",
                "@humanagi/shared/live/schema",
                "@humanagi/shared/live/contract",
              ],
              message:
                "The console uses the lenient parsers (parseMeClient, parseLiveEventClient); TypeBox and the live-event schema and contract are server-only (F-02, F-09).",
            },
            {
              group: ["@humanagi/robot-identity", "@humanagi/robot-identity/*"],
              message:
                "@humanagi/robot-identity is server-only (Node crypto); only the console's stack tests may import its ./testing export (F-07, ADR-0043).",
            },
          ],
        },
      ],
    },
  },
  // theme-init.js runs in the browser before any module (F-02).
  {
    files: ["apps/console/public/**/*.js"],
    languageOptions: { globals: globals.browser, sourceType: "script" },
  },
  // No raw colours and no reserved colours in TypeScript (rules 21 and 22).
  {
    files: ["**/*.ts", "**/*.tsx"],
    rules: { "no-restricted-syntax": ["error", ...COLOUR_LITERAL, RESERVED_LITERAL] },
  },
  // Tailwind classes in the design system and the console (F-01, ADR-0038).
  {
    files: ["packages/design-system/**/*.{ts,tsx}", "apps/console/**/*.{ts,tsx}"],
    plugins: { "better-tailwindcss": betterTailwind },
    settings: {
      "better-tailwindcss": {
        entryPoint: "packages/design-system/src/styles/theme.css",
        // Only variables named for classes are read as class lists, so ordinary
        // text ("Collapse menu") is not.
        variables: [
          [
            "^.*(?:Class|Classes|ClassName|Tone)$",
            [{ match: "strings" }, { match: "objectValues" }],
          ],
          [
            "^(?:statusTone|severityTone|dangerAction|fieldError|alarmBadge|noticeError|dangerMenuItem)$",
            [{ match: "strings" }, { match: "objectValues" }],
          ],
        ],
      },
    },
    rules: {
      "better-tailwindcss/no-unknown-classes": "error",
      "better-tailwindcss/no-restricted-classes": [
        "error",
        { restrict: [...CLASS_RESTRICTIONS, RESERVED_CLASS] },
      ],
    },
  },
  // The audit write path (F-05). Non-overlapping files, each repeating the
  // colour rules: a later no-restricted-syntax replaces an earlier one.
  {
    files: ["services/api/src/**/*.ts"],
    ignores: ["services/api/src/db/**", "services/api/src/audit/**"],
    rules: {
      "no-restricted-syntax": [
        "error",
        ...COLOUR_LITERAL,
        RESERVED_LITERAL,
        ...AUDIT_SQL_LITERAL,
        AUDIT_EXEMPT,
      ],
    },
  },
  {
    files: ["services/api/src/audit/**/*.ts", "packages/db/src/audit/**/*.ts"],
    rules: {
      "no-restricted-syntax": ["error", ...COLOUR_LITERAL, RESERVED_LITERAL, ...AUDIT_SQL_LITERAL],
    },
  },
  // @humanagi/db (F-08, ADR-0044): only its entry point and its named exempt
  // writers may hold the audit SQL and auditExempt.
  {
    files: ["packages/db/src/**/*.ts"],
    ignores: [
      "packages/db/src/audit/**",
      "packages/db/src/core.ts",
      "packages/db/src/audited-tx.ts",
      "packages/db/src/robot-link.ts",
      // F-12: ingest's named exempt writes (ADR-0044 note).
      "packages/db/src/ingest.ts",
    ],
    rules: {
      "no-restricted-syntax": [
        "error",
        ...COLOUR_LITERAL,
        RESERVED_LITERAL,
        ...AUDIT_SQL_LITERAL,
        AUDIT_EXEMPT,
      ],
    },
  },
  // robot-link (F-08) and ingest (F-12): never their own auditExempt or audit SQL (ADR-0044).
  {
    files: ["services/robot-link/**/*.ts", "services/ingest/**/*.ts"],
    rules: {
      "no-restricted-syntax": [
        "error",
        ...COLOUR_LITERAL,
        RESERVED_LITERAL,
        ...AUDIT_SQL_LITERAL,
        AUDIT_EXEMPT,
      ],
    },
  },
  {
    files: ["services/api/test/**/*.ts"],
    ignores: [
      "services/api/test/db/fixtures/**",
      "services/api/test/db/audit-*.int.test.ts",
      "services/api/test/db/outside-effect.int.test.ts",
      "services/api/test/db/cross-tenant.int.test.ts",
      "services/api/test/db/functions.int.test.ts",
    ],
    rules: {
      "no-restricted-syntax": ["error", ...COLOUR_LITERAL, RESERVED_LITERAL, AUDIT_EXEMPT],
    },
  },
  // The one file that may hold reserved colours. Both rules are re-declared
  // without the reserved patterns (not turned off), so the other checks stay.
  {
    files: ["packages/design-system/src/reserved/tones.ts"],
    rules: {
      "no-restricted-syntax": ["error", ...COLOUR_LITERAL],
      "better-tailwindcss/no-restricted-classes": ["error", { restrict: CLASS_RESTRICTIONS }],
    },
  },
);
