import { describe, expect, it, vi } from "vitest";
import type { Pose } from "@humanagi/proto";
import type { LiveEvent } from "@humanagi/shared/live";
import { createLogger } from "@humanagi/shared";
import { TokenBucket } from "./budget.js";
import type { Connection } from "./connection.js";
import { PosePublisher } from "./pose-events.js";
import { Stats } from "./stats.js";

// Synthetic IDs and poses (fixture policy: protocol messages, no physics).
const T = "00000000-0000-4000-8000-0000000000a1";
const S = "5e000000-0000-4000-8000-000000000001";
const POSE: Pose = {
  mapFrame: { xM: 1, yM: 2, headingRad: 0, mapVersion: 1, confidence: 0.9 },
  ageMs: 100,
};
const log = createLogger("t");
log.level = "silent";

const robot = (i: number) => `0b000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
function conn(i: number, at = 1_000): Connection {
  return {
    ready: true,
    isOpen: true,
    identity: { tenantId: T, robotId: robot(i) },
    target: { siteId: S },
    latestPose: POSE,
    latestPoseAt: at,
  } as unknown as Connection;
}

function publisher(conns: Connection[], budget = 400, now = () => 1_250) {
  const events: LiveEvent[] = [];
  const stats = new Stats();
  const p = new PosePublisher({
    connections: () => conns,
    publish: vi.fn((e: LiveEvent) => (events.push(e), Promise.resolve())),
    bucket: new TokenBucket(budget, () => 0),
    stats,
    log,
    now,
  });
  return { p, events, stats };
}

describe("PosePublisher", () => {
  it("publishes each new pose once, with its age at publish time", async () => {
    const { p, events, stats } = publisher([conn(1)]);
    await p.tick();
    await p.tick();
    expect(events).toHaveLength(1);
    expect(events[0]).toEqual({
      v: 1,
      type: "robot.pose",
      tenantId: T,
      siteId: S,
      robotId: robot(1),
      pose: { frame: "map", x: 1, y: 2, heading: 0, mapVersion: 1, confidence: 0.9 },
      ageMs: 350, // 250 ms since it arrived, plus the robot's 100 ms
      at: new Date(1_250).toISOString(),
    });
    expect(stats.get("poses.published")).toBe(1);
  });

  it("skips and counts what the budget does not cover, rotating who goes first", async () => {
    const conns = [1, 2, 3, 4, 5].map((i) => conn(i));
    const { p, events, stats } = publisher(conns, 2);
    await p.tick();
    expect(events.map((e) => e.robotId)).toEqual([robot(1), robot(2)]);
    expect(stats.get("poses.skipped")).toBe(3);
  });

  it("counts a failed publish without throwing", async () => {
    const stats = new Stats();
    const p = new PosePublisher({
      connections: () => [conn(1)],
      publish: () => Promise.reject(new Error("notify failed")),
      bucket: new TokenBucket(10, () => 0),
      stats,
      log,
    });
    await p.tick();
    expect(stats.get("poses.notify_errors")).toBe(1);
  });
});
