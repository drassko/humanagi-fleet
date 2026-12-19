// The readiness file and the Compose health check that reads it (F-08 §11):
// healthy only while the file is recent and the cache can admit robots.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { CacheState } from "@humanagi/robot-identity/cache";
import { startReadiness } from "./ready.js";

const HEALTHCHECK = new URL("../healthcheck.mjs", import.meta.url).pathname;
const dir = mkdtempSync(join(tmpdir(), "robot-link-ready-"));

function healthy(path: string): boolean {
  const r = spawnSync(process.execPath, [HEALTHCHECK], { env: { READY_FILE: path } });
  return r.status === 0;
}

describe("startReadiness", () => {
  it("writes the cache state, its age and the connection count at once", () => {
    const path = join(dir, "now");
    const stop = startReadiness(path, () => ({ state: "fresh", ageMs: 1_200, connected: 3 }));
    stop();
    expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({
      state: "fresh",
      ageMs: 1_200,
      connected: 3,
    });
  });
});

describe("healthcheck.mjs", () => {
  it.each<[CacheState, boolean]>([
    ["fresh", true],
    ["stale", true],
    ["empty", false],
    ["failed", false],
  ])("a %s cache is healthy: %s", (state, expected) => {
    const path = join(dir, state);
    startReadiness(path, () => ({ state, ageMs: 0, connected: 0 }))();
    expect(healthy(path)).toBe(expected);
  });

  it("is unhealthy when the file is old or missing", () => {
    const path = join(dir, "old");
    writeFileSync(path, JSON.stringify({ state: "fresh", at: Date.now() - 60_000 }));
    expect(healthy(path)).toBe(false);
    expect(healthy(join(dir, "missing"))).toBe(false);
  });
});
