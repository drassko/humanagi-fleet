/**
 * The history reads' queries (F-14b Technical Plan §2, §3; plan item 3), under
 * humanagi_tenant_rw inside a tenant transaction. Robots come from F-14a's
 * `positionRobots`, kept points from its `positionPoints` (parameterised), and
 * Map periods from `sitePeriods`; these are the rest. Each uses an existing
 * index: the `(tenant_id, robot_id, time)` key of state rows,
 * `robot_events_robot_time`, `commands_robot` and
 * `telemetry_samples_site_latest`.
 */
import type { Query } from "./audited-tx.js";

export interface HistoryStateRow {
  robot_id: string;
  time: Date;
  site_id: string | null;
  gap_before: boolean;
  connected: boolean;
  activity: string | null;
  paused: boolean;
  error_reason: string | null;
  error_message: string | null;
  run_id: string | null;
  mission_name: string | null;
}

const STATE_COLUMNS = `c.robot_id, c.time, c.site_id, c.gap_before, c.connected, c.activity,
  c.paused, c.error_reason, c.error_message, c.run_id::text AS run_id, c.mission_name`;

/**
 * Each robot's state rows with `time` in [from, to], its last row before
 * `from` and its first row after `to` (F14b-R5), oldest first per robot.
 */
export async function historyStates(
  q: Query,
  robots: readonly string[],
  from: Date,
  to: Date,
): Promise<HistoryStateRow[]> {
  return q.query<HistoryStateRow>(
    `SELECT * FROM (
       SELECT ${STATE_COLUMNS} FROM app.robot_state_changes c
       WHERE c.robot_id = ANY($1::uuid[]) AND c.time >= $2 AND c.time <= $3
       UNION ALL
       SELECT b.* FROM unnest($1::uuid[]) AS r(id)
       CROSS JOIN LATERAL (
         SELECT ${STATE_COLUMNS} FROM app.robot_state_changes c
         WHERE c.robot_id = r.id AND c.time < $2 ORDER BY c.time DESC LIMIT 1
       ) b
       UNION ALL
       SELECT a.* FROM unnest($1::uuid[]) AS r(id)
       CROSS JOIN LATERAL (
         SELECT ${STATE_COLUMNS} FROM app.robot_state_changes c
         WHERE c.robot_id = r.id AND c.time > $3 ORDER BY c.time LIMIT 1
       ) a
     ) rows
     ORDER BY robot_id, time`,
    [robots, from, to],
  );
}

export interface HistoryEventRow {
  robot_id: string;
  time: Date;
  received_at: Date;
  /** bigint: node-postgres returns it as a string. */
  received_seq: string;
  from_previous_boot: boolean;
  gap_before: boolean;
  type: string;
  run_id: string | null;
  node_id: number | null;
  node_name: string | null;
  reason: string | null;
}

/**
 * The robots' events at the site with `time` in [from, to]. A previous-boot
 * event's `time` is its arrival (F-46's check), so this includes those that
 * arrived in the period. Ordered by robot, arrival.
 */
export async function historyEvents(
  q: Query,
  siteId: string,
  robots: readonly string[],
  from: Date,
  to: Date,
): Promise<HistoryEventRow[]> {
  return q.query<HistoryEventRow>(
    `SELECT robot_id, time, received_at, received_seq, from_previous_boot, gap_before, type,
       run_id, node_id, node_name, reason
     FROM app.robot_events
     WHERE robot_id = ANY($2::uuid[]) AND site_id = $1 AND time >= $3 AND time <= $4
     ORDER BY robot_id, received_at, received_seq`,
    [siteId, robots, from, to],
  );
}

export interface HistoryCommandRow {
  robot_id: string;
  created_at: Date;
  verb: string;
  state: string;
  answered_at: Date | null;
  reject_reason: string | null;
}

/** The robots' commands queued in [from, to]; the site scope runs on the derived spans (F14b-R1). */
export async function historyCommands(
  q: Query,
  robots: readonly string[],
  from: Date,
  to: Date,
): Promise<HistoryCommandRow[]> {
  return q.query<HistoryCommandRow>(
    `SELECT robot_id, created_at, verb, state, answered_at, reject_reason
     FROM app.commands
     WHERE robot_id = ANY($1::uuid[]) AND created_at >= $2 AND created_at <= $3
     ORDER BY robot_id, created_at`,
    [robots, from, to],
  );
}

export interface SampleAtRow {
  robot_id: string;
  time: Date | null;
  frame: "map" | "geo" | "unknown" | null;
  x_m: number | null;
  y_m: number | null;
  heading_rad: number | null;
  map_version: string | null;
}

/** Each robot's last stored sample at the site at or before `t` (the moment read). */
export async function sampleAt(
  q: Query,
  siteId: string,
  robots: readonly string[],
  t: Date,
): Promise<SampleAtRow[]> {
  return q.query<SampleAtRow>(
    `SELECT r.id AS robot_id, s.time, s.frame, s.x_m, s.y_m, s.heading_rad, s.map_version
     FROM unnest($2::uuid[]) AS r(id)
     LEFT JOIN LATERAL (
       SELECT t.time, t.frame, t.x_m, t.y_m, t.heading_rad, t.map_version
       FROM app.telemetry_samples t
       WHERE t.robot_id = r.id AND t.site_id = $1 AND t.time <= $3
       ORDER BY t.time DESC LIMIT 1
     ) s ON true
     ORDER BY r.id`,
    [siteId, robots, t],
  );
}

/** The site's Maps with a display name (the robot's map name, else its graph name). */
export async function historyMaps(
  q: Query,
  siteId: string,
): Promise<{ id: string; name: string }[]> {
  return q.query<{ id: string; name: string }>(
    `SELECT id, coalesce(robot_map_name, robot_graph_name, '') AS name
     FROM app.maps WHERE site_id = $1 ORDER BY created_at`,
    [siteId],
  );
}
