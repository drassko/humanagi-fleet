/**
 * The tenant entry point (F-03, F-05; moved here by F-08, ADR-0044). Tenant
 * tables are reachable only through `tx`, which opens a transaction, switches
 * to the service's tenant role and sets the tenant, the request and the actor
 * for that transaction alone. `SET LOCAL ROLE` ends with the transaction, so a
 * pooled connection is back to the service's login, with no access to tenant
 * tables, as soon as the transaction commits or rolls back.
 *
 * The pool belongs to the service that created the core: `CoreDb.pool` is
 * returned to it and never exported by this package.
 */
import { readFileSync } from "node:fs";
import pg from "pg";
import { runAuditedTx, type Query, type TxOptions } from "./audited-tx.js";
import { TenantContextMissing } from "./errors.js";
import { isUuid } from "./uuid.js";

/** How a service reaches PostgreSQL (ADR-0030: TLS 1.3, verify-full against the internal CA). */
export interface DbConnectionConfig {
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
  /** Path to the internal CA certificate (ADR-0030). */
  caFile: string;
}

/** Who makes the change. Later items add their kinds (F-21, F-24, F-40). */
export type Actor =
  | { kind: "person" }
  | { kind: "system" }
  // F-07: an enrolling robot; F-08: a robot's answer to a command.
  | { kind: "robot"; robotId: string };

export interface TenantContext {
  tenantId: string;
  requestId: string;
  /** The person, for `app.current_grants()`; a `person` actor takes its ID from here. */
  personId?: string;
  actor: Actor;
}

export interface CoreDbOptions {
  /** The tenant role `tx` switches to: `humanagi_tenant_rw` for `api` (ADR-0037). */
  tenantRole: string;
  /** The pool's `application_name`, e.g. `humanagi-api`. */
  applicationName: string;
  /** Pool size; default 10. */
  max?: number;
  /** Called when an idle pooled connection fails; pg discards it and opens a new one later. */
  onIdleError?: (err: Error) => void;
  /** Called when a tenant transaction's afterCommit callback throws (F-09); the change stays committed. */
  onAfterCommitError?: (err: unknown) => void;
}

export interface CoreDb {
  readonly tx: <T>(
    ctx: TenantContext,
    fn: (q: Query) => Promise<T>,
    options?: TxOptions,
  ) => Promise<T>;
  /** The service's own pool, for its own methods. */
  readonly pool: pg.Pool;
  /** The pool's connection settings, for a service's extra pools. */
  readonly poolConfig: pg.PoolConfig;
  readonly close: () => Promise<void>;
}

const ROLE = /^[a-z_][a-z0-9_]*$/;

const TX_CONTEXT =
  "SELECT set_config('app.tenant_id', $1, true), set_config('app.request_id', $2, true), set_config('app.person_id', $3, true), set_config('app.actor_kind', $4, true), set_config('app.actor_id', $5, true), set_config('app.on_behalf_of', '', true)";
const APPEND =
  "SELECT out_seq::text AS seq FROM app.audit_append($1, $2, $3::bigint, $4, $5::uuid, $6, $7::jsonb)";

/** The first statement of every tenant transaction for `tenantRole`. */
export function txPrelude(tenantRole: string): string {
  if (!ROLE.test(tenantRole)) throw new Error(`Not a role name: ${tenantRole}`);
  return `BEGIN; SET LOCAL ROLE ${tenantRole}`;
}

/** TLS 1.3 with verify-full against the internal CA (ADR-0030). */
export function connectionSettings(conn: DbConnectionConfig): pg.PoolConfig {
  return {
    host: conn.host,
    port: conn.port,
    database: conn.database,
    user: conn.user,
    password: conn.password,
    ssl: {
      ca: readFileSync(conn.caFile),
      rejectUnauthorized: true,
      servername: conn.host,
      minVersion: "TLSv1.3",
    },
  };
}

export function createCoreDb(conn: DbConnectionConfig, options: CoreDbOptions): CoreDb {
  const begin = txPrelude(options.tenantRole);
  const poolConfig = connectionSettings(conn);
  const pool = new pg.Pool({
    ...poolConfig,
    max: options.max ?? 10,
    application_name: options.applicationName,
  });
  pool.on("error", (err) => options.onIdleError?.(err));

  async function tx<T>(
    ctx: TenantContext,
    fn: (q: Query) => Promise<T>,
    txOptions: TxOptions = {},
  ): Promise<T> {
    if (!isUuid(ctx.tenantId)) throw new TenantContextMissing("Tenant ID missing or not a UUID");
    if (ctx.personId !== undefined && !isUuid(ctx.personId)) {
      throw new TenantContextMissing("Person ID is not a UUID");
    }
    if (typeof ctx.requestId !== "string" || ctx.requestId === "") {
      throw new TenantContextMissing("Request ID missing");
    }
    if (ctx.actor.kind === "person" && ctx.personId === undefined) {
      throw new TenantContextMissing("person actor without personId");
    }
    if (ctx.actor.kind === "robot" && !isUuid(ctx.actor.robotId)) {
      throw new TenantContextMissing("robot actor without a robot ID");
    }
    const actorId =
      ctx.actor.kind === "person"
        ? (ctx.personId ?? "")
        : ctx.actor.kind === "robot"
          ? ctx.actor.robotId
          : "";
    return runAuditedTx(
      pool,
      {
        begin,
        ...(options.onAfterCommitError ? { onAfterCommitError: options.onAfterCommitError } : {}),
        async setup(client) {
          await client.query(TX_CONTEXT, [
            ctx.tenantId,
            ctx.requestId,
            ctx.personId ?? "",
            ctx.actor.kind,
            actorId,
          ]);
        },
        async append(client, entry) {
          const rows = await client.query<{ seq: string }>(APPEND, [
            entry.action,
            entry.stage,
            entry.correlatesSeq === null ? null : entry.correlatesSeq.toString(),
            entry.targetKind,
            entry.targetId,
            entry.reason,
            JSON.stringify(entry.details),
          ]);
          return BigInt(rows.rows[0]?.seq ?? "0");
        },
      },
      fn,
      txOptions,
    );
  }

  return {
    tx,
    pool,
    poolConfig,
    close: () => pool.end(),
  };
}
