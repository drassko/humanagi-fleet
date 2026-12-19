import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CertificateCache, failsClosed, type CertificateRow } from "./cache.js";

const T = "00000000-0000-4000-8000-0000000000a1";
const R1 = "00000000-0000-4000-8000-0000000000b1";
const R2 = "00000000-0000-4000-8000-0000000000b2";
const S = "5e000000-0000-4000-8000-000000000001";
const FP1 = "11".repeat(32);
const FP2 = "22".repeat(32);
const far = new Date(Date.UTC(2099, 0, 1));

const row = (robotId: string, fp: string, notAfter = far): CertificateRow => ({
  tenantId: T,
  robotId,
  siteId: S,
  fingerprintSha256: Buffer.from(fp, "hex"),
  notAfter,
});

const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
const pgError = (code: string) => Object.assign(new Error(code), { code });

function cacheWith(load: () => Promise<CertificateRow[]>) {
  const cache = new CertificateCache({ load, log });
  const connected = new Set<string>();
  const revalidations: string[] = [];
  cache.setListener({
    revalidate: (reason) => revalidations.push(reason),
    connectedFingerprints: () => connected,
  });
  return { cache, connected, revalidations };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(Date.UTC(2026, 11, 17, 12, 0, 0)));
  vi.clearAllMocks();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("failsClosed", () => {
  it.each(["28P01", "28000", "3D000", "42501", "42883", "42P01"])("fails closed on %s", (code) =>
    expect(failsClosed(code)).toBe(true),
  );
  it.each(["08006", "53300", "57014", "40001", "ECONNREFUSED", undefined])(
    "treats %s as an outage",
    (code) => expect(failsClosed(code)).toBe(false),
  );
});

describe("CertificateCache", () => {
  it("refuses everything before the first successful load (cold start)", async () => {
    const { cache } = cacheWith(() => Promise.reject(pgError("08006")));
    await cache.start();
    expect(cache.state()).toBe("empty");
    expect(cache.check(T, R1, FP1)).toBe("cache_empty");
    cache.stop();
  });

  it("accepts only the current fingerprint, and not after notAfter", async () => {
    const soon = new Date(Date.now() + 1_000);
    const { cache } = cacheWith(() => Promise.resolve([row(R1, FP1), row(R2, FP2, soon)]));
    await cache.start();
    expect(cache.check(T, R1, FP1)).toBeUndefined();
    expect(cache.check(T, R1, FP2)).toBe("not_current");
    expect(cache.check(T, "00000000-0000-4000-8000-0000000000ff", FP1)).toBe("not_current");
    expect(cache.check(T, R2, FP2)).toBeUndefined();
    vi.advanceTimersByTime(1_001);
    expect(cache.check(T, R2, FP2)).toBe("not_current");
    cache.stop();
  });

  it("reloads every 30 s and re-checks connections after each load", async () => {
    const load = vi.fn(() => Promise.resolve([row(R1, FP1)]));
    const { cache, revalidations } = cacheWith(load);
    await cache.start();
    expect(load).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(load).toHaveBeenCalledTimes(2);
    expect(revalidations.filter((r) => r === "loaded")).toHaveLength(2);
    cache.stop();
  });

  it("reloads 200 ms after robot.certificate.changed, once for a burst", async () => {
    const load = vi.fn(() => Promise.resolve([row(R1, FP1)]));
    const { cache } = cacheWith(load);
    await cache.start();
    cache.reloadSoon();
    cache.reloadSoon();
    await vi.advanceTimersByTimeAsync(199);
    expect(load).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(load).toHaveBeenCalledTimes(2);
    cache.stop();
  });

  it("retries 5 s after a failed load", async () => {
    let fail = true;
    const load = vi.fn(() =>
      fail ? Promise.reject(pgError("08006")) : Promise.resolve([row(R1, FP1)]),
    );
    const { cache } = cacheWith(load);
    await cache.start();
    fail = false;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(load).toHaveBeenCalledTimes(2);
    expect(cache.state()).toBe("fresh");
    cache.stop();
  });

  it("while stale, admits only fingerprints connected since the last load, until the 15-minute ceiling", async () => {
    let up = true;
    const { cache, connected } = cacheWith(() =>
      up ? Promise.resolve([row(R1, FP1), row(R2, FP2)]) : Promise.reject(pgError("57P01")),
    );
    connected.add(FP1);
    await cache.start();
    up = false;
    await vi.advanceTimersByTimeAsync(61_000);
    expect(cache.state()).toBe("stale");
    expect(cache.check(T, R1, FP1)).toBeUndefined();
    expect(cache.check(T, R2, FP2)).toBe("cache_stale");
    expect(log.error).toHaveBeenCalledWith(
      expect.objectContaining({ event: "robot_link.cache.stale" }),
      expect.any(String),
    );
    await vi.advanceTimersByTimeAsync(15 * 60_000);
    expect(cache.check(T, R1, FP1)).toBe("cache_stale");
    cache.stop();
  });

  it("adds robots that connect while fresh to the reconnect set", async () => {
    let up = true;
    const { cache } = cacheWith(() =>
      up ? Promise.resolve([row(R1, FP1), row(R2, FP2)]) : Promise.reject(pgError("08006")),
    );
    await cache.start();
    cache.noteConnected(FP2);
    up = false;
    await vi.advanceTimersByTimeAsync(61_000);
    expect(cache.check(T, R2, FP2)).toBeUndefined();
    expect(cache.check(T, R1, FP1)).toBe("cache_stale");
    cache.stop();
  });

  it("fails closed at once on a login or permission error", async () => {
    let code: string | undefined;
    const { cache, revalidations } = cacheWith(() =>
      code ? Promise.reject(pgError(code)) : Promise.resolve([row(R1, FP1)]),
    );
    await cache.start();
    code = "28P01";
    await vi.advanceTimersByTimeAsync(30_000);
    expect(cache.state()).toBe("failed");
    expect(cache.check(T, R1, FP1)).toBe("cache_failed");
    expect(revalidations).toContain("failed");
    code = undefined;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(cache.state()).toBe("fresh");
    cache.stop();
  });

  it("treats a pool timeout without a SQLSTATE as an outage, not a refusal", async () => {
    let fail = false;
    const { cache } = cacheWith(() =>
      fail
        ? Promise.reject(new Error("timeout exceeded when trying to connect"))
        : Promise.resolve([row(R1, FP1)]),
    );
    await cache.start();
    fail = true;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(cache.state()).toBe("fresh");
    expect(cache.check(T, R1, FP1)).toBeUndefined();
    cache.stop();
  });

  it("fails closed at the stale limit when the ceiling equals it, with its own event prefix (F-12, ingest)", async () => {
    let up = true;
    const cache = new CertificateCache({
      load: () => (up ? Promise.resolve([row(R1, FP1)]) : Promise.reject(pgError("57P01"))),
      log,
      staleMs: 60_000,
      ceilingMs: 60_000,
      eventPrefix: "ingest",
    });
    const connected = new Set<string>([FP1]);
    cache.setListener({ revalidate: () => undefined, connectedFingerprints: () => connected });
    await cache.start();
    expect(cache.check(T, R1, FP1)).toBeUndefined();
    expect(log.info).toHaveBeenCalledWith(
      expect.objectContaining({ event: "ingest.cache.loaded" }),
      expect.any(String),
    );
    up = false;
    await vi.advanceTimersByTimeAsync(61_000);
    expect(cache.state()).toBe("stale");
    // Connected before the outage, yet refused: no reconnect allowance past the stale limit.
    expect(cache.check(T, R1, FP1)).toBe("cache_stale");
    expect(log.error).toHaveBeenCalledWith(
      expect.objectContaining({ event: "ingest.cache.stale" }),
      expect.any(String),
    );
    cache.stop();
  });
});
