/**
 * robot-link's database access that cannot go through an ordinary audited
 * transaction (F-08 §3, ADR-0044):
 * - presence, telemetry, state changes (F-45) and robot events (F-46) are
 *   written without an audit row, through named methods with one fixed reason;
 *   no caller passes its own;
 * - the cross-tenant definer functions are called on a dedicated connection,
 *   outside the pool, so a busy pool cannot starve the certificate list.
 */
import pg from "pg";
import type { LiveBus } from "@humanagi/shared/live";
import { connectionSettings, type CoreDb, type DbConnectionConfig } from "./core.js";

/** The one reason robot telemetry and presence carry no audit row (ADR-0044). */
const UNAUDITED = "robot telemetry and presence";

/** A database failure, with the SQLSTATE (or the Node error code) kept for classification. */
export class DbError extends Error {
  override name = "DbError";
  /** SQLSTATE, or a Node code such as ECONNREFUSED; undefined when the error had none. */
  readonly code: string | undefined;
  constructor(message: string, options: { cause: unknown }) {
    super(message, options);
    const code = (options.cause as { code?: unknown } | null)?.code;
    this.code = typeof code === "string" ? code : undefined;
  }
}

function wrap(err: unknown): DbError {
  return err instanceof DbError
    ? err
    : new DbError(err instanceof Error ? err.message : String(err), { cause: err });
}

/** One connection outside the pool; reconnects on the next call after a failure. */
export interface DedicatedClient {
  query<R extends object>(sql: string, params?: unknown[]): Promise<R[]>;
  close(): Promise<void>;
}

export function openDedicatedClient(
  conn: DbConnectionConfig,
  options: { applicationName: string; connectTimeoutMs?: number },
): DedicatedClient {
  const settings: pg.ClientConfig = {
    ...connectionSettings(conn),
    application_name: options.applicationName,
    connectionTimeoutMillis: options.connectTimeoutMs ?? 5_000,
    keepAlive: true,
  };
  let client: pg.Client | undefined;
  // One connection attempt at a time: callers that find no client share it.
  let connecting: Promise<pg.Client> | undefined;
  let closed = false;

  function connected(): Promise<pg.Client> {
    if (client) return Promise.resolve(client);
    connecting ??= (async () => {
      const c = new pg.Client(settings);
      // A lost connection is reported on the next query; drop the client now.
      c.on("error", () => {
        if (client === c) client = undefined;
      });
      try {
        await c.connect();
      } catch (err) {
        await c.end().catch(() => undefined);
        throw err;
      }
      client = c;
      return c;
    })().finally(() => {
      connecting = undefined;
    });
    return connecting;
  }

  return {
    async query<R extends object>(sql: string, params: unknown[] = []): Promise<R[]> {
      if (closed) throw new DbError("The dedicated client is closed", { cause: undefined });
      let c: pg.Client | undefined;
      try {
        c = await connected();
        const result = await c.query<R>(sql, params);
        return result.rows;
      } catch (err) {
        // Only the client this query used is dropped: another caller may already hold a
        // newer, working one (several loops share this client; the 2027-01-01 outage finding).
        if (c !== undefined && client === c) {
          client = undefined;
          await c.end().catch(() => undefined);
        }
        throw wrap(err);
      }
    },
    async close(): Promise<void> {
      closed = true;
      const c = client;
      client = undefined;
      await c?.end().catch(() => undefined);
    },
  };
}

/** A robot's current certificate and site (app.robot_link_certificates()). */
export interface CurrentCertificate {
  tenantId: string;
  robotId: string;
  siteId: string;
  fingerprintSha256: Buffer;
  notAfter: Date;
}

export async function certificateList(client: DedicatedClient): Promise<CurrentCertificate[]> {
  const rows = await client.query<{
    out_tenant_id: string;
    out_robot_id: string;
    out_site_id: string;
    out_fingerprint_sha256: Buffer;
    out_not_after: Date;
  }>("SELECT * FROM app.robot_link_certificates()");
  return rows.map((r) => ({
    tenantId: r.out_tenant_id,
    robotId: r.out_robot_id,
    siteId: r.out_site_id,
    fingerprintSha256: r.out_fingerprint_sha256,
    notAfter: r.out_not_after,
  }));
}

/** Marks every presence row disconnected (start-up; F-08 §8). Returns the count. */
export async function resetPresence(client: DedicatedClient): Promise<number> {
  const rows = await client.query<{ n: number }>("SELECT app.robot_link_reset_presence() AS n");
  return rows[0]?.n ?? 0;
}

/**
 * Drops telemetry, state-change and event chunks older than 90 days (F-08 §4,
 * spike A; ADR-0052). Returns the chunks dropped.
 */
export async function pruneTelemetry(client: DedicatedClient): Promise<number> {
  const rows = await client.query<{ n: number }>("SELECT app.robot_link_prune_telemetry() AS n");
  return rows[0]?.n ?? 0;
}

/** How full PostgreSQL's NOTIFY queue is, from 0 to 1 (F-08 §12: reported in robot_link.stats). */
export async function notificationQueueUsage(client: DedicatedClient): Promise<number> {
  const rows = await client.query<{ usage: number }>(
    "SELECT pg_notification_queue_usage() AS usage",
  );
  return Number(rows[0]?.usage ?? 0);
}

/** An open delivery, across tenants (app.robot_link_due_deliveries(), F-18a). */
export interface DueDelivery {
  tenantId: string;
  robotId: string;
  deliveryId: string;
  runId: string;
  deadline: Date;
}

export async function dueDeliveries(client: DedicatedClient): Promise<DueDelivery[]> {
  const rows = await client.query<{
    out_tenant_id: string;
    out_robot_id: string;
    out_id: string;
    out_run_id: string;
    out_deadline: Date;
  }>("SELECT * FROM app.robot_link_due_deliveries()");
  return rows.map((r) => ({
    tenantId: r.out_tenant_id,
    robotId: r.out_robot_id,
    deliveryId: r.out_id,
    runId: r.out_run_id,
    deadline: r.out_deadline,
  }));
}

/** Deletes delivered file bytes no recent delivery names (F-18a §6). Returns the count. */
export async function gcDeliveryFiles(client: DedicatedClient): Promise<number> {
  const rows = await client.query<{ n: number }>("SELECT app.robot_link_delivery_files_gc() AS n");
  return rows[0]?.n ?? 0;
}

/** A queued command, across tenants (app.robot_link_due_commands()). */
export interface DueCommand {
  tenantId: string;
  robotId: string;
  commandId: string;
  expiresAt: Date;
  /** The command's correlation ID: the request ID of its expiry. */
  correlationId: string;
}

export async function dueCommands(client: DedicatedClient): Promise<DueCommand[]> {
  const rows = await client.query<{
    out_tenant_id: string;
    out_robot_id: string;
    out_id: string;
    out_expires_at: Date;
    out_correlation_id: string;
  }>("SELECT * FROM app.robot_link_due_commands()");
  return rows.map((r) => ({
    tenantId: r.out_tenant_id,
    robotId: r.out_robot_id,
    commandId: r.out_id,
    expiresAt: r.out_expires_at,
    correlationId: r.out_correlation_id,
  }));
}

/** The presence columns robot-link may set; undefined leaves a column unchanged. */
export interface PresenceChange {
  robotId: string;
  siteId: string;
  connected?: boolean;
  onlineUntil?: Date | null;
  connectedAt?: Date | null;
  lastSeenAt?: Date | null;
  activity?: string | null;
  paused?: boolean;
  runId?: string | null;
  manualRun?: boolean;
  missionResult?: string | null;
  errorId?: string | null;
  errorSince?: Date | null;
  batteryPercent?: number | null;
  linkType?: string | null;
  signalPercent?: number | null;
  // Presence v2 (F-10 Technical Plan §2): null means "not reported".
  /** The verbs the robot supports, from Hello, with their declared effects; sorted by verb. */
  supportedCommands?: readonly SupportedCommand[] | null;
  /** The verbs the robot allows now, sorted. */
  allowedCommands?: readonly string[] | null;
  errorReason?: string | null;
  errorMessage?: string | null;
  errorResetRequired?: boolean | null;
  maintenanceReason?: string | null;
  charging?: boolean | null;
  missionName?: string | null;
  progressReached?: number | null;
  progressTotal?: number | null;
  /** F-18b: what the progress counts, `waypoint` or `step`; null exactly when the counts are. */
  progressUnit?: "waypoint" | "step" | null;
  /** Set by snapshot-driven writes only, never by a lease renewal. */
  stateChangedAt?: Date | null;
  // F-18a: Hello's facts (fields 7 and 8), written when the stream becomes ready.
  /** Lower-case feature names, e.g. `delivery_v1`. */
  features?: readonly string[];
  /** The platform signing key IDs the robot holds. */
  signingKeyIds?: readonly string[];
  /** F-18b: Hello's agent kind (field 3): `v1_agent`, `shim`, `simulator`, or null when unspecified. */
  agentKind?: "v1_agent" | "shim" | "simulator" | null;
}

/** A verb a robot supports, with the effect it declares (lower-case v1 names). */
export interface SupportedCommand {
  verb: string;
  /** Null when the robot declares none (unspecified) or one v1 does not name. */
  effect: string | null;
}

// Fixed column names: the only identifiers that reach the SQL text.
const COLUMNS: Record<Exclude<keyof PresenceChange, "robotId">, string> = {
  siteId: "site_id",
  connected: "connected",
  onlineUntil: "online_until",
  connectedAt: "connected_at",
  lastSeenAt: "last_seen_at",
  activity: "activity",
  paused: "paused",
  runId: "run_id",
  manualRun: "manual_run",
  missionResult: "mission_result",
  errorId: "error_id",
  errorSince: "error_since",
  batteryPercent: "battery_percent",
  linkType: "link_type",
  signalPercent: "signal_percent",
  supportedCommands: "supported_commands",
  allowedCommands: "allowed_commands",
  errorReason: "error_reason",
  errorMessage: "error_message",
  errorResetRequired: "error_reset_required",
  maintenanceReason: "maintenance_reason",
  charging: "charging",
  missionName: "mission_name",
  progressReached: "progress_reached",
  progressTotal: "progress_total",
  progressUnit: "progress_unit",
  stateChangedAt: "state_changed_at",
  features: "features",
  signingKeyIds: "signing_key_ids",
  agentKind: "agent_kind",
};

export interface PresenceOptions {
  /** Publishes `robot.state` in the same transaction (delivered on commit). Omit for a lease renewal. */
  bus?: LiveBus;
  /** The request ID logged and set in the transaction, e.g. `robot-link:<connection id>`. */
  requestId: string;
}

/**
 * Inserts or updates a robot's presence row, and publishes `robot.state` in the
 * same transaction when `bus` is given. Runs in robot-link's tenant role, with
 * the fixed reason instead of an audit row (ADR-0044). Returns the robot's
 * recorded state after the write (F-45), which renewals ignore.
 */
export async function writePresence(
  core: CoreDb,
  tenantId: string,
  change: PresenceChange,
  options: PresenceOptions,
): Promise<RecordedState> {
  const names: string[] = [];
  const placeholders: string[] = [];
  const values: unknown[] = [tenantId, change.robotId];
  for (const [key, column] of Object.entries(COLUMNS) as [keyof typeof COLUMNS, string][]) {
    const value = change[key];
    if (value === undefined) continue;
    names.push(column);
    if (key === "supportedCommands") {
      // node-postgres sends a JS array as a PostgreSQL array; jsonb needs the JSON text.
      values.push(value === null ? null : JSON.stringify(value));
      placeholders.push(`$${values.length}::jsonb`);
    } else {
      values.push(Array.isArray(value) ? [...(value as readonly string[])] : value);
      placeholders.push(`$${values.length}`);
    }
  }
  const updates = names.map((n) => `${n} = EXCLUDED.${n}`);
  const sql =
    `INSERT INTO app.robot_presence (tenant_id, robot_id${names.map((n) => `, ${n}`).join("")}) ` +
    `VALUES ($1, $2${placeholders.map((p) => `, ${p}`).join("")}) ` +
    `ON CONFLICT (tenant_id, robot_id) DO ${updates.length ? `UPDATE SET ${updates.join(", ")}` : "NOTHING"} ` +
    `RETURNING ${RECORDED_COLUMNS}`;
  try {
    return await core.tx(
      { tenantId, requestId: options.requestId, actor: { kind: "system" } },
      async (q) => {
        const [row] = await q.query<RecordedRow>(sql, values);
        // Defensive: every write names site_id, so the upsert always updates and returns a row.
        if (!row) throw new DbError("presence upsert returned no row", { cause: undefined });
        if (options.bus) {
          await options.bus.publish(
            {
              v: 1,
              type: "robot.state",
              tenantId,
              siteId: change.siteId,
              robotId: change.robotId,
              at: new Date().toISOString(),
            },
            q,
          );
        }
        return toRecordedState(row);
      },
      { auditExempt: UNAUDITED },
    );
  } catch (err) {
    throw wrap(err);
  }
}

// Robot state changes (F-45, ADR-0052) -----------------------------------------

/** A robot's state as app.robot_state_changes records it (F-45 Technical Plan §2). */
export interface RecordedState {
  siteId: string | null;
  connected: boolean;
  activity: string | null;
  maintenanceReason: string | null;
  paused: boolean;
  errorId: string | null;
  errorReason: string | null;
  errorMessage: string | null;
  errorResetRequired: boolean | null;
  runId: string | null;
  missionName: string | null;
  manualRun: boolean;
  missionResult: string | null;
  progressReached: number | null;
  progressTotal: number | null;
  /** F-18b; null on rows recorded before it, read as `waypoint`. */
  progressUnit: "waypoint" | "step" | null;
}

/** The recorded names, in Technical Plan §2 order. */
export type RecordedName =
  | "connected"
  | "site"
  | "activity"
  | "maintenance"
  | "paused"
  | "error"
  | "run"
  | "mission_result"
  | "progress";

/** Each recorded name and the columns it covers, in Technical Plan §2 order: the contract F-14b reads. */
export const RECORDED_FIELDS: Readonly<Record<RecordedName, readonly (keyof RecordedState)[]>> = {
  connected: ["connected"],
  site: ["siteId"],
  activity: ["activity"],
  maintenance: ["maintenanceReason"],
  paused: ["paused"],
  error: ["errorId", "errorReason", "errorMessage", "errorResetRequired"],
  run: ["runId", "missionName", "manualRun"],
  mission_result: ["missionResult"],
  progress: ["progressReached", "progressTotal", "progressUnit"],
};

const RECORDED_NAMES = Object.keys(RECORDED_FIELDS) as RecordedName[];

/** The recorded columns, in the order RecordedState and the history INSERT name them. */
const RECORDED_COLUMNS =
  "site_id, connected, activity, maintenance_reason, paused, error_id, error_reason, " +
  "error_message, error_reset_required, run_id, mission_name, manual_run, mission_result, " +
  "progress_reached, progress_total, progress_unit";

interface RecordedRow {
  site_id: string | null;
  connected: boolean;
  activity: string | null;
  maintenance_reason: string | null;
  paused: boolean;
  error_id: string | null;
  error_reason: string | null;
  error_message: string | null;
  error_reset_required: boolean | null;
  run_id: string | null;
  mission_name: string | null;
  manual_run: boolean;
  mission_result: string | null;
  progress_reached: number | null;
  progress_total: number | null;
  progress_unit: "waypoint" | "step" | null;
}

function toRecordedState(r: RecordedRow): RecordedState {
  return {
    siteId: r.site_id,
    connected: r.connected,
    activity: r.activity,
    maintenanceReason: r.maintenance_reason,
    paused: r.paused,
    errorId: r.error_id,
    errorReason: r.error_reason,
    errorMessage: r.error_message,
    errorResetRequired: r.error_reset_required,
    runId: r.run_id,
    missionName: r.mission_name,
    manualRun: r.manual_run,
    missionResult: r.mission_result,
    progressReached: r.progress_reached,
    progressTotal: r.progress_total,
    progressUnit: r.progress_unit,
  };
}

/** The recorded names whose columns differ between two states, in Technical Plan §2 order. */
export function changedNames(base: RecordedState, state: RecordedState): RecordedName[] {
  return RECORDED_NAMES.filter((name) =>
    RECORDED_FIELDS[name].some((column) => base[column] !== state[column]),
  );
}

const STATE_CHANGE_SQL = `INSERT INTO app.robot_state_changes (tenant_id, robot_id, ${RECORDED_COLUMNS}, changed, gap_before)
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19::text[], $20)`;

/**
 * Inserts one state-change row (F-45 Technical Plan §4): the caller has compared
 * and passes the changed names (every name, for a gap row). Its own transaction,
 * run after the presence write has committed, with a 2 s statement timeout; a
 * failure leaves presence as it is. robot-link's role may insert but not read the
 * table, so the statement has no RETURNING. Runs with the fixed reason instead of
 * an audit row (ADR-0044).
 */
export async function recordStateChange(
  core: CoreDb,
  tenantId: string,
  robotId: string,
  state: RecordedState,
  options: { changed: readonly RecordedName[]; gapBefore: boolean; requestId: string },
): Promise<void> {
  const values = [
    tenantId,
    robotId,
    state.siteId,
    state.connected,
    state.activity,
    state.maintenanceReason,
    state.paused,
    state.errorId,
    state.errorReason,
    state.errorMessage,
    state.errorResetRequired,
    state.runId,
    state.missionName,
    state.manualRun,
    state.missionResult,
    state.progressReached,
    state.progressTotal,
    state.progressUnit,
    [...options.changed],
    options.gapBefore,
  ];
  try {
    await core.tx(
      { tenantId, requestId: options.requestId, actor: { kind: "system" } },
      async (q) => {
        await q.query("SET LOCAL statement_timeout = '2s'");
        await q.query(STATE_CHANGE_SQL, values);
      },
      { auditExempt: UNAUDITED },
    );
  } catch (err) {
    throw wrap(err);
  }
}

/** One robot event as stored (F-46 Technical Plan §2); robot-link builds it from the Event. */
export interface EventRow {
  robotId: string;
  siteId: string | null;
  /** When it happened: receivedAt minus the age, or receivedAt for a previous-boot event. */
  time: Date;
  receivedAt: Date;
  /** The Envelope's seq on its connection. */
  receivedSeq: bigint;
  fromPreviousBoot: boolean;
  eventId: string;
  type: string;
  runId: string | null;
  nodeId: number | null;
  nodeName: string | null;
  captureId: string | null;
  reason: string | null;
  gapBefore: boolean;
}

/**
 * How far back the copy lookup reaches from a new row's receive time (F-46
 * Technical Plan §4): an original's time is at most its age (under 7 days, the
 * agent's age limit) before its own arrival, and a copy arrives at most 24 h
 * after the original.
 */
export const COPY_WINDOW = "8 days";

const EVENT_SQL = `INSERT INTO app.robot_events (tenant_id, robot_id, site_id, time,
  received_at, received_seq, from_previous_boot, event_id, type,
  run_id, node_id, node_name, capture_id, reason, gap_before)
SELECT $1::uuid, $2::uuid, $3::uuid, $4::timestamptz,
  $5::timestamptz, $6::bigint, $7::boolean, $8::text, $9::text,
  $10::text, $11::integer, $12::text, $13::text, $14::text,
  $15::boolean
WHERE NOT EXISTS (
  SELECT 1 FROM app.robot_events
   WHERE tenant_id = $1::uuid AND robot_id = $2::uuid
     AND event_id = $8::text
     AND time >= $5::timestamptz - INTERVAL '${COPY_WINDOW}'
     AND time <= $5::timestamptz)
RETURNING 1`;

/**
 * Stores one robot event unless the robot already has a row with the same
 * event_id inside the copy window (F-46 Technical Plan §4). Its own
 * transaction with a 2 s statement timeout. query() returns rows only, so the
 * statement returns one row when it wrote one; the lookup and RETURNING need
 * SELECT, which robot-link's role has on this table. Runs with the fixed reason
 * instead of an audit row (ADR-0044). The caller runs one robot's events one at
 * a time, so two copies are never checked at once.
 */
export async function recordEvent(
  core: CoreDb,
  tenantId: string,
  row: EventRow,
  options: { requestId: string },
): Promise<"inserted" | "duplicate"> {
  const values = [
    tenantId,
    row.robotId,
    row.siteId,
    row.time,
    row.receivedAt,
    row.receivedSeq.toString(),
    row.fromPreviousBoot,
    row.eventId,
    row.type,
    row.runId,
    row.nodeId,
    row.nodeName,
    row.captureId,
    row.reason,
    row.gapBefore,
  ];
  try {
    const rows = await core.tx(
      { tenantId, requestId: options.requestId, actor: { kind: "system" } },
      async (q) => {
        await q.query("SET LOCAL statement_timeout = '2s'");
        return q.query(EVENT_SQL, values);
      },
      { auditExempt: UNAUDITED },
    );
    return rows.length === 1 ? "inserted" : "duplicate";
  } catch (err) {
    throw wrap(err);
  }
}

/** One telemetry sample (F-08 §9): a pose, with the last state's fields carried forward. */
export interface TelemetryRow {
  robotId: string;
  /** F-14a: the site the robot was at when the sample was taken (its connection's site). */
  siteId: string;
  /** When the robot took the pose: receive time minus its age. */
  time: Date;
  frame: "map" | "geo" | "unknown";
  xM?: number;
  yM?: number;
  headingRad?: number;
  mapVersion?: number;
  confidence?: number;
  latitudeDeg?: number;
  longitudeDeg?: number;
  accuracyM?: number;
  batteryPercent?: number | null;
  activity?: string | null;
  linkType?: string | null;
  signalPercent?: number | null;
}

// One array parameter per column, so the SQL text is fixed whatever the row count.
// ON CONFLICT names no target: a named target needs SELECT on its columns, and
// robot-link's role may only insert. The table's one unique key is
// (tenant_id, robot_id, time), so only a duplicate sample is ignored.
const TELEMETRY_SQL = `INSERT INTO app.telemetry_samples (tenant_id, robot_id, time, frame, x_m, y_m,
    heading_rad, map_version, confidence, latitude_deg, longitude_deg, accuracy_m,
    battery_percent, activity, link_type, signal_percent, site_id)
  SELECT $1, * FROM unnest($2::uuid[], $3::timestamptz[], $4::text[], $5::real[], $6::real[],
    $7::real[], $8::bigint[], $9::real[], $10::double precision[], $11::double precision[],
    $12::real[], $13::smallint[], $14::text[], $15::text[], $16::smallint[], $17::uuid[])
  ON CONFLICT DO NOTHING`;

/**
 * Inserts a tenant's samples in one statement (F-08 §9). A duplicate
 * (robot, time) is ignored. Returns the number of rows sent: robot-link's role
 * may insert but not read telemetry, so the statement has no RETURNING. Runs in
 * robot-link's tenant role, with the fixed reason instead of an audit row.
 */
export async function writeTelemetry(
  core: CoreDb,
  tenantId: string,
  rows: readonly TelemetryRow[],
  options: { requestId: string },
): Promise<number> {
  if (rows.length === 0) return 0;
  const col = <T>(f: (r: TelemetryRow) => T | undefined | null): (T | null)[] =>
    rows.map((r) => f(r) ?? null);
  const values = [
    tenantId,
    col((r) => r.robotId),
    col((r) => r.time),
    col((r) => r.frame),
    col((r) => r.xM),
    col((r) => r.yM),
    col((r) => r.headingRad),
    col((r) => r.mapVersion),
    col((r) => r.confidence),
    col((r) => r.latitudeDeg),
    col((r) => r.longitudeDeg),
    col((r) => r.accuracyM),
    col((r) => r.batteryPercent),
    col((r) => r.activity),
    col((r) => r.linkType),
    col((r) => r.signalPercent),
    col((r) => r.siteId),
  ];
  try {
    return await core.tx(
      { tenantId, requestId: options.requestId, actor: { kind: "system" } },
      async (q) => {
        await q.query(TELEMETRY_SQL, values);
        return rows.length;
      },
      { auditExempt: UNAUDITED },
    );
  } catch (err) {
    throw wrap(err);
  }
}

// F-18a: map registries and dispatched runs' progress -------------------------

/** One point cloud the robot reports (MapRegistry, Envelope field 18). */
export interface RegistryEntry {
  mapId: string;
  pcdFile: string;
  pcdDir: string;
}

/**
 * Stores a robot's reported map registry, replacing the last one. Robot-reported
 * data, like presence: written without an audit row, with the fixed reason.
 */
export async function putRegistry(
  core: CoreDb,
  tenantId: string,
  robotId: string,
  entries: readonly RegistryEntry[],
  truncated: boolean,
  requestId: string,
): Promise<void> {
  try {
    await core.tx(
      { tenantId, requestId, actor: { kind: "system" } },
      async (q) => {
        await q.query(
          `INSERT INTO app.robot_map_registries (tenant_id, robot_id, entries, truncated, received_at)
           VALUES ($1, $2, $3::jsonb, $4, now())
           ON CONFLICT (tenant_id, robot_id)
           DO UPDATE SET entries = EXCLUDED.entries, truncated = EXCLUDED.truncated,
                         received_at = EXCLUDED.received_at`,
          [tenantId, robotId, JSON.stringify(entries), truncated],
        );
      },
      { auditExempt: UNAUDITED },
    );
  } catch (err) {
    throw wrap(err);
  }
}

/** The moves of a dispatched run that the robot's own reports make (F-18a §6). */
export type RunProgress = "running" | "paused" | "completed" | "aborted";

const PROGRESS_FROM: Readonly<Record<RunProgress, readonly string[]>> = Object.freeze({
  running: ["dispatched", "paused"],
  paused: ["running"],
  completed: ["dispatched", "running", "paused"],
  aborted: ["dispatched", "running", "paused"],
});

/**
 * Moves a dispatched run forward on what the robot reported: robot telemetry,
 * written without an audit row (author decision, 2027-01-01); a failure is
 * audited by robot-link itself. Only rows F-18a dispatched move. Returns the
 * run's site when it moved, undefined otherwise.
 */
export async function advanceRun(
  core: CoreDb,
  tenantId: string,
  runId: string,
  to: RunProgress,
  requestId: string,
): Promise<{ siteId: string; robotId: string; sinceDispatchMs: number } | undefined> {
  try {
    return await core.tx(
      { tenantId, requestId, actor: { kind: "system" } },
      async (q) => {
        const final = to === "completed" || to === "aborted";
        const rows = await q.query<{ site_id: string; robot_id: string; since_ms: string }>(
          `UPDATE app.mission_runs
           SET mission_status = $2,
               mission_reason = CASE WHEN $2 = 'aborted' THEN 'cancelled' ELSE mission_reason END,
               mission_ended_at = CASE WHEN $3 THEN now() ELSE mission_ended_at END
           WHERE id = $1 AND origin = 'dispatch' AND mission_status = ANY($4::text[])
           RETURNING site_id, robot_id,
                     (extract(epoch FROM now() - created_at) * 1000)::bigint::text AS since_ms`,
          [runId, to, final, [...PROGRESS_FROM[to]]],
        );
        const row = rows[0];
        return row === undefined
          ? undefined
          : { siteId: row.site_id, robotId: row.robot_id, sinceDispatchMs: Number(row.since_ms) };
      },
      { auditExempt: UNAUDITED },
    );
  } catch (err) {
    throw wrap(err);
  }
}
