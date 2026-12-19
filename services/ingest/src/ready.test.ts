import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { isReady, startReadiness } from "./ready.js";

describe("readiness", () => {
  it("is ready only with a fresh certificate list and a reachable bucket", () => {
    expect(isReady({ state: "fresh", bucket: true })).toBe(true);
    expect(isReady({ state: "stale", bucket: true })).toBe(false);
    expect(isReady({ state: "empty", bucket: true })).toBe(false);
    expect(isReady({ state: "failed", bucket: true })).toBe(false);
    expect(isReady({ state: "fresh", bucket: false })).toBe(false);
  });

  it("writes the file the health check reads", () => {
    const dir = mkdtempSync(join(tmpdir(), "ingest-ready-"));
    try {
      const path = join(dir, "ready");
      const stop = startReadiness(path, () => ({
        state: "fresh",
        ageMs: 10,
        bucket: true,
        streams: 1,
      }));
      stop();
      const written = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
      expect(written).toMatchObject({ state: "fresh", bucket: true, ready: true });
      expect(typeof written["at"]).toBe("number");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
