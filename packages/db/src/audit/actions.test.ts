import { readFileSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { AUDIT_ACTIONS } from "./actions.js";

// The closed action list for Python (F-20a, ADR-0051): names, target kinds and
// stages only. humanagi_db's contract test reads it; regenerate with gen:actions.
const JSON_FILE = new URL("./actions.json", import.meta.url);

function generated(): string {
  const out: Record<string, { targetKind: string; stages: readonly string[] }> = {};
  for (const name of Object.keys(AUDIT_ACTIONS).sort()) {
    const spec = AUDIT_ACTIONS[name as keyof typeof AUDIT_ACTIONS];
    out[name] = { targetKind: spec.targetKind, stages: spec.stages };
  }
  return `${JSON.stringify(out, null, 2)}\n`;
}

describe("actions.json", () => {
  it("matches AUDIT_ACTIONS", () => {
    const text = generated();
    if (process.env["UPDATE_GENERATED"] === "1") writeFileSync(JSON_FILE, text);
    expect(readFileSync(JSON_FILE, "utf8")).toBe(text);
  });
});
