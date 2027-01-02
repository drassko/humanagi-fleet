/**
 * Robot queries (F-07, Technical Plan §2, §3, §7), each run inside a tenant
 * transaction, so row-level security limits them to the transaction's tenant.
 * F-08 adds the state read and the command rows; F-10 adds the fleet read and
 * presence v2 (F-10 Technical Plan §2, §3).
 */
import type { Static } from "typebox";
import type { Query } from "../db/index.js";
import { ProblemError } from "../plugins/problem.js";
import type { CommandSchema } from "../routes/robot-schemas.js";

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

// Commands (F-08 §7) ------------------------------------------------------------

type CommandVerb = Static<typeof CommandSchema>["verb"];

export interface CommandRow {
  id: string;
  robot_id: string;
  verb: CommandVerb;
  state: string;
  revision: string;
  ttl_ms: number;
  issued_at: Date;
  expires_at: Date;
  reject_reason: string | null;
  mission_result: string | null;
  answered_at: Date | null;
  request_hash: Buffer;
  created_at: Date;
}

const COMMAND_COLUMN_NAMES = [
  "id",
  "robot_id",
  "verb",
  "state",
  "revision",
  "ttl_ms",
  "issued_at",
  "expires_at",
  "reject_reason",
  "mission_result",
  "answered_at",
  "request_hash",
  "created_at",
] as const;

/** The command columns, optionally qualified by a table alias. */
export const commandColumns = (alias?: string): string =>
  COMMAND_COLUMN_NAMES.map((c) => (alias ? `${alias}.${c}` : c)).join(", ");

export const COLUMNS = commandColumns();

export function toCommand(r: CommandRow): Static<typeof CommandSchema> {
  return {
    commandId: r.id,
    robotId: r.robot_id,
    verb: r.verb,
    state: r.state as Static<typeof CommandSchema>["state"],
    revision: r.revision,
    ttlMs: r.ttl_ms,
    issuedAt: r.issued_at.toISOString(),
    expiresAt: r.expires_at.toISOString(),
    rejectReason: r.reject_reason,
    missionResult: r.mission_result,
    answeredAt: r.answered_at?.toISOString() ?? null,
  };
}

/** The verbs F-10's command bar offers, and their latest command in the state read. */
export const LATEST_VERBS = ["stop_request", "end_mission", "reset"] as const;

export type LatestCommand = Static<typeof CommandSchema> & { issuedBy: string | null };

export interface LatestCommands {
  stopRequest: LatestCommand | null;
  endMission: LatestCommand | null;
  reset: LatestCommand | null;
}

/**
 * The latest command of each verb F-10 offers, with the issuer's display name
 * (F-10 Technical Plan §3.2). The name comes through app.tenant_people(), so a
 * person who is no longer a member reads as null.
 */
export async function latestCommands(q: Query, robotId: string): Promise<LatestCommands> {
  const rows = await q.query<CommandRow & { issued_by_name: string | null }>(
    `WITH people AS (SELECT out_person_id, out_name FROM app.tenant_people())
     SELECT DISTINCT ON (c.verb) ${commandColumns("c")}, p.out_name AS issued_by_name
     FROM app.commands c LEFT JOIN people p ON p.out_person_id = c.issued_by
     WHERE c.robot_id = $1 AND c.verb = ANY($2::text[])
     ORDER BY c.verb, c.created_at DESC, c.id DESC`,
    [robotId, [...LATEST_VERBS]],
  );
  const of = (verb: string): LatestCommand | null => {
    const row = rows.find((r) => r.verb === verb);
    return row === undefined ? null : { ...toCommand(row), issuedBy: row.issued_by_name };
  };
  return { stopRequest: of("stop_request"), endMission: of("end_mission"), reset: of("reset") };
}

// Presence (F-08 §8, presence v2 from F-10) ---------------------------------------

/** The presence v2 columns both reads return (F-10 Technical Plan §2). */
export interface PresenceV2Row {
  connected: boolean;
  online_until: Date | null;
  connected_at: Date | null;
  last_seen_at: Date | null;
  activity: string | null;
  paused: boolean;
  run_id: string | null;
  manual_run: boolean;
  mission_result: string | null;
  error_id: string | null;
  error_since: Date | null;
  error_reason: string | null;
  error_reset_required: boolean | null;
  battery_percent: number | null;
  charging: boolean | null;
  link_type: string | null;
  signal_percent: number | null;
  supported_commands: { verb: string; effect: string | null }[] | null;
  allowed_commands: string[] | null;
  maintenance_reason: string | null;
  mission_name: string | null;
  progress_reached: number | null;
  progress_total: number | null;
  progress_unit: "waypoint" | "step" | null;
  state_changed_at: Date | null;
}

/** The presence v2 fields as both reads answer them (camelCase). */
export function toPresence(r: PresenceV2Row) {
  return {
    connected: r.connected,
    onlineUntil: r.online_until?.toISOString() ?? null,
    connectedAt: r.connected_at?.toISOString() ?? null,
    stateChangedAt: r.state_changed_at?.toISOString() ?? null,
    supportedCommands: r.supported_commands,
    allowedCommands: r.allowed_commands,
    errorReason: r.error_reason,
    errorResetRequired: r.error_reset_required,
    maintenanceReason: r.maintenance_reason,
    charging: r.charging,
    missionName: r.mission_name,
    progress:
      r.progress_reached === null || r.progress_total === null
        ? null
        : {
            reached: r.progress_reached,
            total: r.progress_total,
            // F-18b: rows written before the unit existed count waypoints.
            unit: r.progress_unit ?? "waypoint",
          },
    lastSeenAt: r.last_seen_at?.toISOString() ?? null,
    activity: r.activity,
    paused: r.paused,
    runId: r.run_id,
    manualRun: r.manual_run,
    errorId: r.error_id,
    errorSince: r.error_since?.toISOString() ?? null,
    batteryPercent: r.battery_percent,
    link: { type: r.link_type, signalPercent: r.signal_percent },
  };
}

/** The presence columns of PresenceV2Row, from `app.robot_presence p`. */
const PRESENCE_SELECT = `coalesce(p.connected, false) AS connected, p.online_until, p.connected_at,
       p.last_seen_at, p.activity, coalesce(p.paused, false) AS paused, p.run_id,
       coalesce(p.manual_run, false) AS manual_run, p.mission_result, p.error_id, p.error_since,
       p.error_reason, p.error_reset_required, p.battery_percent, p.charging, p.link_type,
       p.signal_percent, p.supported_commands, p.allowed_commands, p.maintenance_reason,
       p.mission_name, p.progress_reached, p.progress_total, p.progress_unit, p.state_changed_at`;

/** A robot's fleet row (F-10 Technical Plan §3.1). */
export interface FleetRow extends PresenceV2Row {
  id: string;
  name: string;
  site_id: string;
  role: "inspection" | "guide";
  model_code: string;
  model_name: string;
  stop_id: string | null;
  stop_state: string | null;
  stop_issued_at: Date | null;
  stop_expires_at: Date | null;
  stop_issued_by: string | null;
}

/**
 * The fleet rows of the robots on `siteIds` that are not retired, ordered by
 * name; at most `limit`. `robotId` narrows it to one robot. Robots never
 * connected have no presence row and read as not connected. No position.
 */
export async function fleetOf(
  q: Query,
  siteIds: readonly string[],
  robotId: string | null,
  limit: number,
): Promise<FleetRow[]> {
  return q.query<FleetRow>(
    `WITH people AS (SELECT out_person_id, out_name FROM app.tenant_people())
     SELECT r.id, r.name, r.site_id, r.role, m.code AS model_code, m.name AS model_name,
       ${PRESENCE_SELECT},
       s.id AS stop_id, s.state AS stop_state, s.issued_at AS stop_issued_at,
       s.expires_at AS stop_expires_at, s.issued_by_name AS stop_issued_by
     FROM app.robots r
     JOIN app.robot_models m ON m.id = r.model_id
     LEFT JOIN app.robot_presence p ON p.tenant_id = r.tenant_id AND p.robot_id = r.id
     LEFT JOIN LATERAL (
       SELECT c.id, c.state, c.issued_at, c.expires_at, pp.out_name AS issued_by_name
       FROM app.commands c LEFT JOIN people pp ON pp.out_person_id = c.issued_by
       WHERE c.tenant_id = r.tenant_id AND c.robot_id = r.id AND c.verb = 'stop_request'
       ORDER BY c.created_at DESC, c.id DESC LIMIT 1
     ) s ON true
     WHERE r.retired_at IS NULL AND r.site_id = ANY($1::uuid[])
       AND ($2::uuid IS NULL OR r.id = $2::uuid)
     ORDER BY r.name, r.id
     LIMIT $3`,
    [[...siteIds], robotId, limit],
  );
}

/** The database's clock, for the console's lease timer (F-10 Technical Plan §4). */
export async function serverTime(q: Query): Promise<Date> {
  const rows = await q.query<{ now: Date }>("SELECT now() AS now");
  const now = rows[0]?.now;
  if (now === undefined) throw new Error("SELECT now() returned no row");
  return now;
}

/** A robot's presence and latest state, as robot-link wrote them (F-08 §8). */
export interface RobotStateRow extends PresenceV2Row {
  online: boolean;
  error_message: string | null;
  /**
   * The latest telemetry sample recorded at this site (F-08 build phase 4;
   * F-14a §3: samples from another site, or from before F-14a, are never
   * returned); null when there is none.
   */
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
    `SELECT ${PRESENCE_SELECT},
       coalesce(p.connected AND p.online_until > now(), false) AS online, p.error_message,
       t.time AS pose_at, t.frame, t.x_m, t.y_m, t.heading_rad, t.map_version, t.confidence,
       t.latitude_deg, t.longitude_deg, t.accuracy_m
     FROM app.robots r
     LEFT JOIN app.robot_presence p ON p.tenant_id = r.tenant_id AND p.robot_id = r.id
     LEFT JOIN LATERAL (
       SELECT s.time, s.frame, s.x_m, s.y_m, s.heading_rad, s.map_version, s.confidence,
         s.latitude_deg, s.longitude_deg, s.accuracy_m
       FROM app.telemetry_samples s
       WHERE s.tenant_id = r.tenant_id AND s.robot_id = r.id AND s.site_id = $2
       ORDER BY s.time DESC LIMIT 1
     ) t ON true
     WHERE r.id = $1 AND r.site_id = $2`,
    [robotId, siteId],
  );
  const row = rows[0];
  if (row === undefined) throw new ProblemError("not-found");
  return row;
}
