/**
 * robot-link's database access that cannot go through an ordinary audited
 * transaction (F-08 §3, ADR-0044):
 * - presence (and, in build phase 4, telemetry) is written without an audit
 *   row, through named methods with one fixed reason; no caller passes its own;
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
  let closed = false;

  async function connected(): Promise<pg.Client> {
    if (client) return client;
    const c = new pg.Client(settings);
    // A lost connection is reported on the next query; drop the client now.
    c.on("error", () => {
      if (client === c) client = undefined;
    });
    await c.connect();
    client = c;
    return c;
  }

  return {
    async query<R extends object>(sql: string, params: unknown[] = []): Promise<R[]> {
      if (closed) throw new DbError("The dedicated client is closed", { cause: undefined });
      try {
        const c = await connected();
        const result = await c.query<R>(sql, params);
        return result.rows;
      } catch (err) {
        const failed = client;
        client = undefined;
        await failed?.end().catch(() => undefined);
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

/** A queued command, across tenants (app.robot_link_due_commands()). */
export interface DueCommand {
  tenantId: string;
  robotId: string;
  commandId: string;
  expiresAt: Date;
}

export async function dueCommands(client: DedicatedClient): Promise<DueCommand[]> {
  const rows = await client.query<{
    out_tenant_id: string;
    out_robot_id: string;
    out_id: string;
    out_expires_at: Date;
  }>("SELECT * FROM app.robot_link_due_commands()");
  return rows.map((r) => ({
    tenantId: r.out_tenant_id,
    robotId: r.out_robot_id,
    commandId: r.out_id,
    expiresAt: r.out_expires_at,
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
 * the fixed reason instead of an audit row (ADR-0044).
 */
export async function writePresence(
  core: CoreDb,
  tenantId: string,
  change: PresenceChange,
  options: PresenceOptions,
): Promise<void> {
  const names: string[] = [];
  const values: unknown[] = [tenantId, change.robotId];
  for (const [key, column] of Object.entries(COLUMNS) as [keyof typeof COLUMNS, string][]) {
    const value = change[key];
    if (value === undefined) continue;
    names.push(column);
    values.push(value);
  }
  const placeholders = names.map((_, i) => `$${i + 3}`);
  const updates = names.map((n) => `${n} = EXCLUDED.${n}`);
  const sql =
    `INSERT INTO app.robot_presence (tenant_id, robot_id${names.map((n) => `, ${n}`).join("")}) ` +
    `VALUES ($1, $2${placeholders.map((p) => `, ${p}`).join("")}) ` +
    `ON CONFLICT (tenant_id, robot_id) DO ${updates.length ? `UPDATE SET ${updates.join(", ")}` : "NOTHING"}`;
  try {
    await core.tx(
      { tenantId, requestId: options.requestId, actor: { kind: "system" } },
      async (q) => {
        await q.query(sql, values);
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
      },
      { auditExempt: UNAUDITED },
    );
  } catch (err) {
    throw wrap(err);
  }
}
