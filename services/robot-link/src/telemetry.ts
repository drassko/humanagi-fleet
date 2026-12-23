/**
 * Telemetry (F-08 §9): every 1 s, the latest pose of each robot that sent one
 * since the last tick becomes one row of app.telemetry_samples, with the last
 * StateSnapshot's battery, activity and link carried forward. Rows are written
 * with one insert per tenant. During an outage the second's rows are dropped
 * and counted: the trail is replay data, not a record (rule 9 covers uploads).
 */
import type { Pose } from "@humanagi/proto";
import type { TelemetryRow } from "@humanagi/db";
import type { LivePose } from "@humanagi/shared/live";
import type { Logger } from "@humanagi/shared";
import type { Carried, Connection } from "./connection.js";
import type { Stats } from "./stats.js";

export const SAMPLE_MS = 1_000;
const WARN_EVERY_MS = 60_000;

const finite = (...values: number[]): boolean => values.every((v) => Number.isFinite(v));

/**
 * A robot's pose as the platform keeps it. A position with a non-finite or
 * out-of-range value is treated as unknown, so one bad pose cannot fail a
 * tenant's whole insert (the table's CHECKs) or an event (the live schema).
 */
export function poseOf(pose: Pose): LivePose {
  const m = pose.mapFrame;
  if (m) {
    return finite(m.xM, m.yM, m.headingRad, m.confidence)
      ? {
          frame: "map",
          x: m.xM,
          y: m.yM,
          heading: m.headingRad,
          mapVersion: m.mapVersion,
          confidence: Math.min(1, Math.max(0, m.confidence)),
        }
      : { frame: "unknown" };
  }
  const g = pose.geographic;
  if (g) {
    const ok =
      finite(g.latitudeDeg, g.longitudeDeg, g.headingRad, g.accuracyM) &&
      Math.abs(g.latitudeDeg) <= 90 &&
      Math.abs(g.longitudeDeg) <= 180;
    return ok
      ? {
          frame: "geo",
          lat: g.latitudeDeg,
          lon: g.longitudeDeg,
          heading: g.headingRad,
          accuracy: Math.max(0, g.accuracyM),
        }
      : { frame: "unknown" };
  }
  return { frame: "unknown" };
}

/** One telemetry row: sampled when the robot took the pose (receive time minus its age). */
export function telemetryRow(
  robotId: string,
  siteId: string,
  pose: Pose,
  receivedAtMs: number,
  carried: Carried,
): TelemetryRow {
  const p = poseOf(pose);
  const time = new Date(receivedAtMs - pose.ageMs);
  const position =
    p.frame === "map"
      ? {
          xM: p.x,
          yM: p.y,
          headingRad: p.heading,
          mapVersion: p.mapVersion,
          confidence: p.confidence,
        }
      : p.frame === "geo"
        ? { latitudeDeg: p.lat, longitudeDeg: p.lon, headingRad: p.heading, accuracyM: p.accuracy }
        : {};
  return { robotId, siteId, time, frame: p.frame, ...position, ...carried };
}

export interface SamplerDeps {
  connections: () => Iterable<Connection>;
  /** writeTelemetry for one tenant; resolves to the rows sent (duplicates are ignored). */
  write: (tenantId: string, rows: TelemetryRow[]) => Promise<number>;
  stats: Stats;
  log: Pick<Logger, "warn">;
  now?: () => number;
}

export class TelemetrySampler {
  /** The receive time of the pose last sampled, per connection. */
  private readonly sampled = new WeakMap<Connection, number>();
  private busy = false;
  private lastWarn = -Infinity;
  private readonly now: () => number;

  constructor(private readonly deps: SamplerDeps) {
    this.now = deps.now ?? Date.now;
  }

  /** Samples and writes one second. A tick that finds the last one still writing is skipped. */
  async tick(): Promise<void> {
    if (this.busy) {
      this.deps.stats.inc("telemetry.ticks_skipped");
      return;
    }
    this.busy = true;
    try {
      const byTenant = new Map<string, TelemetryRow[]>();
      for (const c of this.deps.connections()) {
        if (!c.ready || !c.isOpen || !c.latestPose) continue;
        if (c.latestPoseAt <= (this.sampled.get(c) ?? 0)) continue;
        this.sampled.set(c, c.latestPoseAt);
        const { tenantId, robotId } = c.identity;
        const rows = byTenant.get(tenantId) ?? [];
        // F-14a: the connection's site, which follows a move (robot.moved, reload).
        rows.push(telemetryRow(robotId, c.siteId, c.latestPose, c.latestPoseAt, c.carried));
        byTenant.set(tenantId, rows);
      }
      await Promise.all(
        [...byTenant].map(async ([tenantId, rows]) => {
          try {
            this.deps.stats.inc("telemetry.sent", await this.deps.write(tenantId, rows));
          } catch (err) {
            this.deps.stats.inc("telemetry.dropped", rows.length);
            const t = this.now();
            if (t - this.lastWarn >= WARN_EVERY_MS) {
              this.lastWarn = t;
              this.deps.log.warn(
                {
                  event: "robot_link.telemetry.dropped",
                  tenant_id: tenantId,
                  rows: rows.length,
                  err,
                },
                "telemetry not written; dropped (logged at most once a minute)",
              );
            }
          }
        }),
      );
    } finally {
      this.busy = false;
    }
  }
}
