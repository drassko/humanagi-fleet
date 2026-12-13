import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { CONTRAST_PAIRS, DECORATIVE } from "./contrast-pairs.js";
import { STYLES } from "./support/tokens.js";

// Every colour a component uses must appear in a registered contrast pair, so
// the registry stays complete as components change (F-01 goal 5).
const SRC = resolve(STYLES, "..");

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.(ts|tsx)$/.test(entry) && !/\.(test|stories)\.tsx?$/.test(entry) ? [path] : [];
  });
}

describe("colour coverage", () => {
  it("every hf-* colour class used in src/ is in a registered pair", () => {
    const registered = new Set<string>(DECORATIVE);
    for (const p of CONTRAST_PAIRS) {
      registered.add(p.fg);
      registered.add(p.bg);
      if (p.under) registered.add(p.under);
    }
    const missing: string[] = [];
    for (const file of sourceFiles(SRC)) {
      const text = readFileSync(file, "utf8");
      for (const m of text.matchAll(
        /(?<![\w-])(?:[\w-]+:)*(?:bg|text|border|ring-offset|ring|outline)-(hf-[a-z0-9-]+)/g,
      )) {
        const name = m[1];
        if (name && !registered.has(name)) missing.push(`${relative(SRC, file)}: ${m[0]}`);
      }
    }
    expect(missing, "Register a contrast pair in test/contrast-pairs.ts").toEqual([]);
  });
});
