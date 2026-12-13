/**
 * The only module that talks to PostgreSQL (F-03, ADR-0037). Tenant tables are
 * reachable only through `tx`, which opens a transaction, switches to the
 * tenant role and sets the tenant for that transaction alone. The pool is never
 * exported; outside `tx`, the database refuses tenant tables (permission denied).
 */
import { readFileSync } from "node:fs";
import pg from "pg";
import type { DbConfig } from "../config.js";
import { TenantContextMissing } from "./errors.js";

export { isTenantContextError, TenantContextMissing } from "./errors.js";

export interface TenantContext {
  tenantId: string;
  requestId: string;
  personId?: string;
}

/** What a transaction callback may do: parameterised queries, returning rows. */
export interface Query {
  query<R extends object = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<R[]>;
}

export interface ResolvedTenant {
  tenantId: string;
  status: string;
}

export interface Db {
  tx<T>(ctx: TenantContext, fn: (q: Query) => Promise<T>): Promise<T>;
  resolveTenant(orgId: string): Promise<ResolvedTenant | null>;
  ping(): Promise<void>;
  close(): Promise<void>;
}

export interface DbOptions {
  /** Called when an idle pooled connection fails; pg discards it and opens a new one later. */
  onIdleError?: (err: Error) => void;
  /** Pool size. */
  max?: number;
}

/**
 * The first statement of every tenant transaction. `SET LOCAL ROLE` ends with
 * the transaction, so a pooled connection is back to `humanagi_api`, with no
 * access to tenant tables, as soon as the transaction commits or rolls back.
 * Exported for the database tests only.
 */
export const TX_PRELUDE = "BEGIN; SET LOCAL ROLE humanagi_tenant_rw";
const TX_CONTEXT =
  "SELECT set_config('app.tenant_id', $1, true), set_config('app.request_id', $2, true), set_config('app.person_id', $3, true)";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID.test(value);
}

export function createDb(cfg: DbConfig, options: DbOptions = {}): Db {
  const pool = new pg.Pool({
    host: cfg.host,
    port: cfg.port,
    database: cfg.database,
    user: cfg.user,
    password: cfg.password,
    max: options.max ?? 10,
    application_name: "humanagi-api",
    ssl: {
      ca: readFileSync(cfg.caFile),
      rejectUnauthorized: true,
      servername: cfg.host,
      minVersion: "TLSv1.3",
    },
  });
  pool.on("error", (err) => options.onIdleError?.(err));

  async function tx<T>(ctx: TenantContext, fn: (q: Query) => Promise<T>): Promise<T> {
    if (!isUuid(ctx.tenantId)) throw new TenantContextMissing("Tenant ID missing or not a UUID");
    if (ctx.personId !== undefined && !isUuid(ctx.personId)) {
      throw new TenantContextMissing("Person ID is not a UUID");
    }
    if (typeof ctx.requestId !== "string" || ctx.requestId === "") {
      throw new TenantContextMissing("Request ID missing");
    }

    const client = await pool.connect();
    let open = true;
    const q: Query = {
      async query<R extends object>(sql: string, params?: unknown[]): Promise<R[]> {
        if (!open) throw new Error("Query used after its transaction ended");
        const result = await client.query<R>(sql, params);
        return result.rows;
      },
    };

    let discard = false;
    try {
      await client.query(TX_PRELUDE);
      await client.query(TX_CONTEXT, [ctx.tenantId, ctx.requestId, ctx.personId ?? ""]);
      const value = await fn(q);
      open = false;
      await client.query("COMMIT");
      return value;
    } catch (err) {
      open = false;
      try {
        await client.query("ROLLBACK");
      } catch {
        // The connection is unusable; it is destroyed instead of returned to the pool.
        discard = true;
      }
      throw err;
    } finally {
      open = false;
      client.release(discard);
    }
  }

  async function resolveTenant(orgId: string): Promise<ResolvedTenant | null> {
    const result = await pool.query<{ tenant_id: string; status: string }>(
      "SELECT tenant_id, status FROM app.resolve_tenant($1)",
      [orgId],
    );
    const row = result.rows[0];
    return row ? { tenantId: row.tenant_id, status: row.status } : null;
  }

  async function ping(): Promise<void> {
    await pool.query("SELECT 1");
  }

  async function close(): Promise<void> {
    await pool.end();
  }

  return { tx, resolveTenant, ping, close };
}
