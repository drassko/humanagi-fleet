/**
 * Robot queries (F-07, Technical Plan §2, §3, §7), each run inside a tenant
 * transaction, so row-level security limits them to the transaction's tenant.
 */
import type { Query } from "../db/index.js";
import { ProblemError } from "../plugins/problem.js";

export type CertificateState =
  "retired" | "valid" | "expired" | "token_issued" | "revoked" | "not_enrolled";

/** The robot shape every robot route answers with (camelCase, as the rest of the API). */
export interface Robot {
  id: string;
  name: string;
  model: { id: string; code: string; name: string };
  hardwareSerial: string;
  role: "inspection" | "guide";
  legacyName: string | null;
  certificateState: CertificateState;
  notAfter: string | null;
  tokenExpiresAt: string | null;
}

export interface RobotRow {
  id: string;
  site_id: string | null;
  name: string;
  hardware_serial: string;
  role: "inspection" | "guide";
  legacy_name: string | null;
  retired_at: Date | null;
  current_certificate_id: string | null;
  model_id: string;
  model_code: string;
  model_name: string;
  cert_not_after: Date | null;
  token_expires_at: Date | null;
  last_end_reason: string | null;
}

const ROBOT_SELECT = `
  SELECT r.id, r.site_id, r.name, r.hardware_serial, r.role, r.legacy_name, r.retired_at,
         r.current_certificate_id,
         m.id AS model_id, m.code AS model_code, m.name AS model_name,
         c.not_after AS cert_not_after,
         (SELECT t.expires_at FROM app.robot_enrollment_tokens t
           WHERE t.robot_id = r.id AND t.used_at IS NULL AND t.cancelled_at IS NULL
             AND t.expires_at > now()
           ORDER BY t.issued_at DESC LIMIT 1) AS token_expires_at,
         (SELECT lc.end_reason FROM app.robot_certificates lc
           WHERE lc.robot_id = r.id ORDER BY lc.issued_at DESC LIMIT 1) AS last_end_reason
  FROM app.robots r
  JOIN app.robot_models m ON m.id = r.model_id
  LEFT JOIN app.robot_certificates c ON c.id = r.current_certificate_id`;

/** Derived in this order, first match wins (Technical Plan, plan item 23). */
export function certificateState(r: RobotRow, now: Date): CertificateState {
  if (r.retired_at !== null) return "retired";
  if (r.current_certificate_id !== null && r.cert_not_after !== null) {
    return r.cert_not_after.getTime() > now.getTime() ? "valid" : "expired";
  }
  if (r.token_expires_at !== null) return "token_issued";
  if (r.last_end_reason === "revoked") return "revoked";
  return "not_enrolled";
}

export function toRobot(r: RobotRow, now: Date): Robot {
  return {
    id: r.id,
    name: r.name,
    model: { id: r.model_id, code: r.model_code, name: r.model_name },
    hardwareSerial: r.hardware_serial,
    role: r.role,
    legacyName: r.legacy_name,
    certificateState: certificateState(r, now),
    notAfter: r.cert_not_after?.toISOString() ?? null,
    tokenExpiresAt: r.token_expires_at?.toISOString() ?? null,
  };
}

/** A page of a site's robots, ordered by name and ID. */
export async function listRobots(
  q: Query,
  siteId: string,
  after: [string, string] | null,
  limit: number,
): Promise<RobotRow[]> {
  return q.query<RobotRow>(
    `${ROBOT_SELECT}
     WHERE r.site_id = $1 AND ($2::text IS NULL OR (r.name, r.id) > ($2::text, $3::uuid))
     ORDER BY r.name, r.id LIMIT $4`,
    [siteId, after?.[0] ?? null, after?.[1] ?? null, limit],
  );
}

/** Any robot of the tenant by ID (retired ones too), or undefined. */
export async function robotById(q: Query, robotId: string): Promise<RobotRow | undefined> {
  const rows = await q.query<RobotRow>(`${ROBOT_SELECT} WHERE r.id = $1`, [robotId]);
  return rows[0];
}

/**
 * The robot at this site, in the same transaction as the change (Technical
 * Plan §3): a robot of another site, or a retired one (it has no site), is
 * `not-found`, so naming a site one manages never reaches another site's robot.
 * `lock` takes the row lock a change needs.
 */
export async function robotAtSite(
  q: Query,
  siteId: string,
  robotId: string,
  lock = false,
): Promise<RobotRow> {
  if (lock) {
    await q.query("SELECT id FROM app.robots WHERE id = $1 AND site_id = $2 FOR UPDATE", [
      robotId,
      siteId,
    ]);
  }
  const rows = await q.query<RobotRow>(`${ROBOT_SELECT} WHERE r.id = $1 AND r.site_id = $2`, [
    robotId,
    siteId,
  ]);
  const row = rows[0];
  if (row === undefined) throw new ProblemError("not-found");
  return row;
}

/**
 * Ends the robot's current certificate (if any) with a reason and clears the
 * pointer; returns the ended certificate's ID.
 */
export async function endCurrentCertificate(
  q: Query,
  robotId: string,
  reason: "superseded" | "revoked" | "retired",
  endedBy: string | null,
): Promise<string | null> {
  const rows = await q.query<{ id: string }>(
    `UPDATE app.robot_certificates c SET ended_at = now(), end_reason = $2, ended_by = $3
     FROM app.robots r
     WHERE r.id = $1 AND c.id = r.current_certificate_id AND c.ended_at IS NULL
     RETURNING c.id`,
    [robotId, reason, endedBy],
  );
  await q.query("UPDATE app.robots SET current_certificate_id = NULL WHERE id = $1", [robotId]);
  return rows[0]?.id ?? null;
}

/** Cancels the robot's unused, uncancelled token (expired or not); returns its ID. */
export async function cancelOpenToken(
  q: Query,
  robotId: string,
  cancelledBy: string,
): Promise<string | null> {
  const rows = await q.query<{ id: string }>(
    `UPDATE app.robot_enrollment_tokens SET cancelled_at = now(), cancelled_by = $2
     WHERE robot_id = $1 AND used_at IS NULL AND cancelled_at IS NULL
     RETURNING id`,
    [robotId, cancelledBy],
  );
  return rows[0]?.id ?? null;
}

export const pgCode = (err: unknown): unknown => (err as { code?: unknown } | null)?.code;
export const pgConstraint = (err: unknown): unknown =>
  (err as { constraint?: unknown } | null)?.constraint;

/** Maps the two uniqueness indexes to their problem types (Technical Plan §2). */
export function mapUniqueViolation(err: unknown): never {
  if (pgCode(err) === "23505") {
    if (pgConstraint(err) === "robots_serial_active_key")
      throw new ProblemError("robot-serial-taken");
    if (pgConstraint(err) === "robots_name_active_key") throw new ProblemError("robot-name-taken");
  }
  throw err;
}

/** A robot's presence and latest state, as robot-link wrote them (F-08 §8). */
export interface RobotStateRow {
  connected: boolean;
  online: boolean;
  last_seen_at: Date | null;
  activity: string | null;
  paused: boolean;
  run_id: string | null;
  manual_run: boolean;
  mission_result: string | null;
  error_id: string | null;
  error_since: Date | null;
  battery_percent: number | null;
  link_type: string | null;
  signal_percent: number | null;
  /** The latest telemetry sample (F-08 build phase 4); null when there is none. */
  pose_at: Date | null;
  frame: "map" | "geo" | "unknown" | null;
  x_m: number | null;
  y_m: number | null;
  heading_rad: number | null;
  /** bigint: node-postgres returns it as a string. */
  map_version: string | null;
  confidence: number | null;
  latitude_deg: number | null;
  longitude_deg: number | null;
  accuracy_m: number | null;
}

/**
 * The state of a robot at a site; not-found when the robot is not at that site.
 * A robot robot-link has never seen has no presence row: it is reported offline
 * with nothing known.
 */
export async function robotState(
  q: Query,
  siteId: string,
  robotId: string,
): Promise<RobotStateRow> {
  const rows = await q.query<RobotStateRow>(
    `SELECT coalesce(p.connected, false) AS connected,
       coalesce(p.connected AND p.online_until > now(), false) AS online,
       p.last_seen_at, p.activity, coalesce(p.paused, false) AS paused, p.run_id,
       coalesce(p.manual_run, false) AS manual_run, p.mission_result, p.error_id, p.error_since,
       p.battery_percent, p.link_type, p.signal_percent,
       t.time AS pose_at, t.frame, t.x_m, t.y_m, t.heading_rad, t.map_version, t.confidence,
       t.latitude_deg, t.longitude_deg, t.accuracy_m
     FROM app.robots r
     LEFT JOIN app.robot_presence p ON p.tenant_id = r.tenant_id AND p.robot_id = r.id
     LEFT JOIN LATERAL (
       SELECT s.time, s.frame, s.x_m, s.y_m, s.heading_rad, s.map_version, s.confidence,
         s.latitude_deg, s.longitude_deg, s.accuracy_m
       FROM app.telemetry_samples s
       WHERE s.tenant_id = r.tenant_id AND s.robot_id = r.id
       ORDER BY s.time DESC LIMIT 1
     ) t ON true
     WHERE r.id = $1 AND r.site_id = $2`,
    [robotId, siteId],
  );
  const row = rows[0];
  if (row === undefined) throw new ProblemError("not-found");
  return row;
}
