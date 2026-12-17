/**
 * Live pose events (F-08 §9): at `ROBOT_POSE_EVENT_HZ` (1–5), the latest pose
 * of each robot that sent a new one is published as `robot.pose` on
 * hf_live_pose, outside any transaction. The install-wide budget
 * (`ROBOT_POSE_NOTIFY_BUDGET`) caps notifications: when it runs out, the rest
 * of the tick's poses are skipped and counted, and the next tick sends the
 * latest. Each tick starts one robot further on, so a short budget does not
 * always skip the same robots.
 */
import type { LiveEvent } from "@humanagi/shared/live";
import type { Logger } from "@humanagi/shared";
import type { TokenBucket } from "./budget.js";
import type { Connection } from "./connection.js";
import type { Stats } from "./stats.js";
import { poseOf } from "./telemetry.js";

const WARN_EVERY_MS = 60_000;
const MAX_AGE_MS = 4_294_967_295;

export interface PosePublisherDeps {
  connections: () => Iterable<Connection>;
  publish: (event: LiveEvent) => Promise<void>;
  bucket: TokenBucket;
  stats: Stats;
  log: Pick<Logger, "warn">;
  now?: () => number;
}

export class PosePublisher {
  /** The receive time of the pose last published, per connection. */
  private readonly published = new WeakMap<Connection, number>();
  private offset = 0;
  private busy = false;
  private lastWarn = -Infinity;
  private readonly now: () => number;

  constructor(private readonly deps: PosePublisherDeps) {
    this.now = deps.now ?? Date.now;
  }

  async tick(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      const fresh = [...this.deps.connections()].filter(
        (c) => c.ready && c.isOpen && c.latestPose && c.latestPoseAt > (this.published.get(c) ?? 0),
      );
      if (fresh.length === 0) return;
      const start = this.offset % fresh.length;
      this.offset = start + 1;
      const order = [...fresh.slice(start), ...fresh.slice(0, start)];
      const sends: Promise<void>[] = [];
      for (const [i, c] of order.entries()) {
        if (!this.deps.bucket.take()) {
          this.deps.stats.inc("poses.skipped", order.length - i);
          break;
        }
        const pose = c.latestPose;
        if (!pose) continue;
        this.published.set(c, c.latestPoseAt);
        const { tenantId, robotId } = c.identity;
        sends.push(
          this.deps
            .publish({
              v: 1,
              type: "robot.pose",
              tenantId,
              siteId: c.target.siteId,
              robotId,
              pose: poseOf(pose),
              ageMs: Math.min(MAX_AGE_MS, Math.max(0, this.now() - c.latestPoseAt + pose.ageMs)),
              at: new Date(this.now()).toISOString(),
            })
            .then(
              () => this.deps.stats.inc("poses.published"),
              (err: unknown) => this.failed(err),
            ),
        );
      }
      await Promise.all(sends);
    } finally {
      this.busy = false;
    }
  }

  private failed(err: unknown): void {
    this.deps.stats.inc("poses.notify_errors");
    const t = this.now();
    if (t - this.lastWarn < WARN_EVERY_MS) return;
    this.lastWarn = t;
    this.deps.log.warn(
      { event: "robot_link.pose.notify_failed", err },
      "pose event not published (logged at most once a minute)",
    );
  }
}
