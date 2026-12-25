/**
 * The live map's positions read (F-14a Technical Plan §5, plan item 26), under
 * humanagi_tenant_rw inside a tenant transaction. Every read of stored
 * positions filters on `site_id` (§3): rows written before F-14a carry no site
 * and are never returned. The Map rule (§6) is applied by the route, with
 * `sitePeriods` from ./maps.ts.
 */
import type { Query } from "./audited-tx.js";

/** The width of a path bucket: the read keeps the last sample in each (F14a-R2). */
export const POSITION_BUCKET_SECONDS = 2;

/** A robot asked for, with its model's top speed and its newest sample at the site. */
export interface PositionRobotRow {
  robot_id: string;
  /** numeric: node-postgres returns it as a string; null until input 4 fills it. */
  max_speed_mps: string | null;
  at: Date | null;
  frame: "map" | "geo" | "unknown" | null;
  x_m: number | null;
  y_m: number | null;
  heading_rad: number | null;
  /** bigint: node-postgres returns it as a string. */
  map_version: string | null;
  confidence: number | null;
}

/** One kept sample: the last one in its bucket (2 s for the live hour, F-14b's size for history). */
export interface PositionPointRow {
  robot_id: string;
  time: Date;
  frame: "map" | "geo" | "unknown";
  /** Null for the `geo` and `unknown` frames, which history reads too (F-14b). */
  x_m: number | null;
  y_m: number | null;
  heading_rad: number | null;
  map_version: string | null;
}

/** F-14b (Technical Plan §2, plan item 2): history's bucket, frames and bucket origin. */
export interface PositionPointOptions {
  bucketSeconds?: number;
  frames?: readonly ("map" | "geo" | "unknown")[];
  /** Buckets align to this time; F-14a's live read aligns to the Unix epoch. */
  origin?: Date;
}

/**
 * The robots of `robots` that are at the site now or have a position recorded
 * there, each with its newest sample at the site at any age. The lateral
 * lookup is shaped for `telemetry_samples_site_latest` (tenant, robot, site,
 * time DESC). Another tenant's robots are invisible (RLS).
 */
export async function positionRobots(
  q: Query,
  siteId: string,
  robots: readonly string[],
): Promise<PositionRobotRow[]> {
  return q.query<PositionRobotRow>(
    `SELECT r.id AS robot_id, m.max_speed_mps,
       t.time AS at, t.frame, t.x_m, t.y_m, t.heading_rad, t.map_version, t.confidence
     FROM app.robots r
     JOIN app.robot_models m ON m.id = r.model_id
     LEFT JOIN LATERAL (
       SELECT s.time, s.frame, s.x_m, s.y_m, s.heading_rad, s.map_version, s.confidence
       FROM app.telemetry_samples s
       WHERE s.tenant_id = r.tenant_id AND s.robot_id = r.id AND s.site_id = $1
       ORDER BY s.time DESC LIMIT 1
     ) t ON true
     WHERE r.id = ANY($2::uuid[]) AND (r.site_id = $1 OR t.time IS NOT NULL)
     ORDER BY r.id`,
    [siteId, robots],
  );
}

/**
 * The samples of `robots` at the site in (from, to], the last one in each
 * bucket, oldest first per robot. F-14a's live read takes the defaults (2 s,
 * map frame only, epoch-aligned); F-14b's history read passes its bucket, all
 * frames and the period's start as the origin, so live and history share one
 * query (F14b-D7).
 */
export async function positionPoints(
  q: Query,
  siteId: string,
  robots: readonly string[],
  from: Date,
  to: Date,
  options: PositionPointOptions = {},
): Promise<PositionPointRow[]> {
  const bucket = options.bucketSeconds ?? POSITION_BUCKET_SECONDS;
  const frames = options.frames ?? ["map"];
  const origin = options.origin ?? new Date(0);
  return q.query<PositionPointRow>(
    `SELECT robot_id, time, frame, x_m, y_m, heading_rad, map_version FROM (
       SELECT DISTINCT ON (s.robot_id, public.time_bucket(make_interval(secs => $5), s.time, $7::timestamptz))
         s.robot_id, s.time, s.frame, s.x_m, s.y_m, s.heading_rad, s.map_version
       FROM app.telemetry_samples s
       WHERE s.robot_id = ANY($2::uuid[]) AND s.site_id = $1 AND s.frame = ANY($6::text[])
         AND s.time > $3 AND s.time <= $4
       ORDER BY s.robot_id, public.time_bucket(make_interval(secs => $5), s.time, $7::timestamptz),
         s.time DESC
     ) kept
     ORDER BY robot_id, time`,
    [siteId, robots, from, to, bucket, frames, origin],
  );
}

/** Whether the Map is one of the site's (current or replaced). */
export async function siteHasMap(q: Query, siteId: string, mapId: string): Promise<boolean> {
  const rows = await q.query("SELECT 1 FROM app.maps WHERE id = $1 AND site_id = $2", [
    mapId,
    siteId,
  ]);
  return rows.length > 0;
}
