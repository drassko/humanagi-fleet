/**
 * Creates the scratch CSS file the shadcn CLI writes its own CSS variables into
 * (components.json → tailwind.css). Git ignores it and nothing imports it, so
 * shadcn's variable names never reach the theme (F-01, T2). The CLI reads the
 * `@import "tailwindcss"` line to detect Tailwind v4.
 */
import { existsSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scratch = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../src/styles/shadcn-scratch.css",
);
if (!existsSync(scratch)) writeFileSync(scratch, '@import "tailwindcss";\n');
