/**
 * Writes the package's copy of the design tokens (F-01, R2): a header line, a
 * newline, then the unchanged bytes of docs/design-system/tokens.css, the source
 * of truth. `pnpm check:docs` fails when the copy differs.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const TOKENS_HEADER =
  "/* GENERATED from docs/design-system/tokens.css by sync-tokens.ts. Do not edit. */";

export function syncTokens(sourcePath: string, destPath: string): void {
  const source = readFileSync(sourcePath);
  writeFileSync(destPath, Buffer.concat([Buffer.from(`${TOKENS_HEADER}\n`), source]));
}

const here = dirname(fileURLToPath(import.meta.url));
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  syncTokens(
    resolve(here, "../../../docs/design-system/tokens.css"),
    resolve(here, "../src/styles/tokens.css"),
  );
}
