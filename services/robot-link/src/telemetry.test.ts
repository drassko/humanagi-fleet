import { describe, expect, it, vi } from "vitest";
import type { Pose } from "@humanagi/proto";
import type { TelemetryRow } from "@humanagi/db";
import { createLogger } from "@humanagi/shared";
import type { Carried, Connection } from "./connection.js";
import { Stats } from "./stats.js";
import { poseOf, telemetryRow, TelemetrySampler } from "./telemetry.js";

// Synthetic IDs and poses (fixture policy: protocol messages, no physics).
const T1 = "00000000-0000-4000-8000-0000000000a1";
const T2 = "00000000-0000-4000-8000-0000000000a2";
const SITE_A = "00000000-0000-4000-8000-0000000000c1";
const SITE_B = "00000000-0000-4000-8000-0000000000c2";
const CARRIED: Carried = {
  batteryPercent: 81,
  activity: "inspecting",
  linkType: "wifi",
  signalPercent: 80,
};
const MAP: Pose = {
  mapFrame: { xM: 1.5, yM: -2, headingRad: 0.5, mapVersion: 3, confidence: 0.9 },
  ageMs: 200,
};

const log = createLogger("t");
log.level = "silent";

function conn(tenantId: string, robotId: string, pose?: Pose, at = 10_000): Connection {
  return {
    ready: true,
    isOpen: true,
    identity: { tenantId, robotId },
    siteId: SITE_A,
    latestPose: pose,
    latestPoseAt: at,
    carried: CARRIED,
  } as unknown as Connection;
}

describe("poseOf and telemetryRow", () => {
  it("maps a map-frame pose and samples it when the robot took it", () => {
    const row = telemetryRow("r1", SITE_A, MAP, 10_000, CARRIED);
    expect(row).toEqual({
      robotId: "r1",
      siteId: SITE_A,
      time: new Date(9_800),
      frame: "map",
      xM: 1.5,
      yM: -2,
      headingRad: 0.5,
      mapVersion: 3,
      confidence: 0.9,
      ...CARRIED,
    });
  });

  it("maps a geographic pose, and an unknown one with no position", () => {
    const geo: Pose = {
      geographic: { latitudeDeg: 41.99, longitudeDeg: 21.42, headingRad: 0, accuracyM: 2.5 },
      ageMs: 0,
    };
    expect(poseOf(geo)).toEqual({
      frame: "geo",
      lat: 41.99,
      lon: 21.42,
      heading: 0,
      accuracy: 2.5,
    });
    expect(poseOf({ unknown: {}, ageMs: 0 })).toEqual({ frame: "unknown" });
    expect(poseOf({ ageMs: 0 })).toEqual({ frame: "unknown" });
    expect(telemetryRow("r1", SITE_A, { unknown: {}, ageMs: 0 }, 5, CARRIED)).toMatchObject({
      frame: "unknown",
    });
  });

  it("treats a non-finite or out-of-range position as unknown, and clamps confidence", () => {
    expect(poseOf({ mapFrame: { ...MAP.mapFrame!, xM: Number.NaN }, ageMs: 0 })).toEqual({
      frame: "unknown",
    });
    const far: Pose = {
      geographic: { latitudeDeg: 91, longitudeDeg: 0, headingRad: 0, accuracyM: 1 },
      ageMs: 0,
    };
    expect(poseOf(far)).toEqual({ frame: "unknown" });
    expect(poseOf({ mapFrame: { ...MAP.mapFrame!, confidence: 1.7 }, ageMs: 0 })).toMatchObject({
      confidence: 1,
    });
  });
});

describe("TelemetrySampler", () => {
  function sampler(
    conns: Connection[],
    write = vi.fn((_t: string, rows: TelemetryRow[]) => Promise.resolve(rows.length)),
  ) {
    const stats = new Stats();
    return {
      s: new TelemetrySampler({ connections: () => conns, write, stats, log }),
      stats,
      write,
    };
  }

  it("writes one insert per tenant, and samples each pose once", async () => {
    const conns = [conn(T1, "r1", MAP), conn(T1, "r2", MAP), conn(T2, "r3", MAP), conn(T2, "r4")];
    const { s, stats, write } = sampler(conns);
    await s.tick();
    expect(write).toHaveBeenCalledTimes(2);
    expect(write.mock.calls.map(([t, rows]) => [t, rows.length]).sort()).toEqual([
      [T1, 2],
      [T2, 1],
    ]);
    expect(stats.get("telemetry.sent")).toBe(3);
    await s.tick(); // no new poses
    expect(write).toHaveBeenCalledTimes(2);
    (conns[0] as { latestPoseAt: number }).latestPoseAt = 11_000;
    await s.tick();
    expect(write).toHaveBeenCalledTimes(3);
  });

  it("writes the connection's site, and the new site after a move (F-14a)", async () => {
    const c = conn(T1, "r1", MAP);
    const { s, write } = sampler([c]);
    await s.tick();
    expect(write.mock.calls[0]?.[1][0]?.siteId).toBe(SITE_A);
    (c as { siteId: string }).siteId = SITE_B; // what Connection.moveTo does
    (c as { latestPoseAt: number }).latestPoseAt = 11_000;
    await s.tick();
    expect(write.mock.calls[1]?.[1][0]?.siteId).toBe(SITE_B);
  });

  it("skips robots not ready", async () => {
    const c = conn(T1, "r1", MAP);
    (c as { ready: boolean }).ready = false;
    const { s, write } = sampler([c]);
    await s.tick();
    expect(write).not.toHaveBeenCalled();
  });

  it("drops and counts a tenant's rows when the write fails, and never retries them", async () => {
    const write = vi.fn(() =>
      Promise.reject(Object.assign(new Error("down"), { code: "ECONNREFUSED" })),
    );
    const { s, stats } = sampler([conn(T1, "r1", MAP), conn(T1, "r2", MAP)], write);
    await s.tick();
    expect(stats.get("telemetry.dropped")).toBe(2);
    await s.tick();
    expect(write).toHaveBeenCalledTimes(1);
  });

  it("skips a tick while the previous one is still writing", async () => {
    let release: () => void = () => undefined;
    const write = vi.fn(() => new Promise<number>((r) => (release = () => r(1))));
    const { s, stats } = sampler([conn(T1, "r1", MAP)], write);
    const first = s.tick();
    await s.tick();
    expect(stats.get("telemetry.ticks_skipped")).toBe(1);
    release();
    await first;
  });
});
