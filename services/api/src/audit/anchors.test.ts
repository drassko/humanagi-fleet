import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  appendAnchor,
  anchorFileName,
  parseAnchorLine,
  readLastAnchor,
  type AnchorLine,
} from "./anchors.js";

const entry = (seq: string) => ({ seq, hash: "ab".repeat(32), state: "ok" as const, swept: "0" });
const lineAt = (seq: string): AnchorLine => ({
  at: "2026-12-14T10:00:00.000Z",
  platform: entry(seq),
  tenants: [{ tenant_id: "5a1e0c4b-7d2a-4f3e-8b6c-1a2b3c4d5e01", ...entry(seq) }],
});

let dir = "";
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "anchors-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("anchor lines", () => {
  it("parse back to the same line, and refuse partial or malformed lines", () => {
    const text = JSON.stringify(lineAt("4"));
    expect(parseAnchorLine(text)).toEqual(lineAt("4"));
    expect(parseAnchorLine(text.slice(0, 40))).toBeNull();
    expect(
      parseAnchorLine(JSON.stringify({ ...lineAt("4"), platform: { ...entry("4"), hash: "zz" } })),
    ).toBeNull();
  });

  it("are appended one per line, and the last valid one is read back", async () => {
    const at = new Date("2026-12-14T10:00:00Z");
    await appendAnchor(dir, lineAt("1"), at);
    await appendAnchor(dir, lineAt("2"), at);
    const last = await readLastAnchor(dir);
    expect(last?.line.platform.seq).toBe("2");
    expect(last?.skipped).toBe(0);
  });

  it("fall back past a torn last line, and the next append starts on a new line", async () => {
    const at = new Date("2026-12-14T10:00:00Z");
    const path = join(dir, anchorFileName(at));
    await writeFile(
      path,
      `${JSON.stringify(lineAt("1"))}\n${JSON.stringify(lineAt("2")).slice(0, 30)}`,
    );
    const last = await readLastAnchor(dir);
    expect(last?.line.platform.seq).toBe("1");
    expect(last?.skipped).toBe(1);
    await appendAnchor(dir, lineAt("3"), at);
    const lines = (await readFile(path, "utf8")).split("\n");
    expect(parseAnchorLine(lines[2] ?? "")?.platform.seq).toBe("3");
    expect((await readLastAnchor(dir))?.line.platform.seq).toBe("3");
  });

  it("are read from the newest file", async () => {
    await appendAnchor(dir, lineAt("1"), new Date("2026-12-13T10:00:00Z"));
    await appendAnchor(dir, lineAt("2"), new Date("2026-12-14T10:00:00Z"));
    expect((await readLastAnchor(dir))?.file).toBe("anchors-2026-12-14.ndjson");
  });

  it("give null for a missing or empty directory", async () => {
    expect(await readLastAnchor(join(dir, "none"))).toBeNull();
    expect(await readLastAnchor(dir)).toBeNull();
  });
});
