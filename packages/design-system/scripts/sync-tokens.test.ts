import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { syncTokens, TOKENS_HEADER } from "./sync-tokens.js";

describe("syncTokens", () => {
  it("writes the header, a newline and the unchanged source bytes, and is stable", () => {
    const dir = mkdtempSync(join(tmpdir(), "sync-tokens-"));
    const source = join(dir, "tokens.css");
    const dest = join(dir, "copy.css");
    writeFileSync(source, ":root { --space-x: 4px; }\n");
    syncTokens(source, dest);
    const first = readFileSync(dest, "utf8");
    expect(first).toBe(`${TOKENS_HEADER}\n:root { --space-x: 4px; }\n`);
    syncTokens(source, dest);
    expect(readFileSync(dest, "utf8")).toBe(first);
  });
});
