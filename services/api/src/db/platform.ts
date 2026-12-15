/**
 * The platform transaction (F-04, Technical Plan §8; the F-05 line for platform
 * writers): a separate pool as `humanagi_platform`, built only by the
 * provisioning entry point. The API's `Db` has no platform path. Every platform
 * transaction that writes must queue a platform audit entry (the same commit
 * check as `db.tx`); entries are appended through `app.platform_audit_append`.
 *
 * All provisioning SQL lives here, in `src/db/`; `src/provision` calls the
 * typed helpers below, which run inside a `platformTx`.
 */
import { readFileSync } from "node:fs";
import pg from "pg";
import type { DbConfig } from "../config.js";
import { runAuditedTx, type Query, type TxOptions } from "./audited-tx.js";
import { isUuid, type Actor } from "./index.js";

export interface PlatformContext {
  requestId: string;
  actor: Actor;
}

export interface PlatformDb {
  platformTx<T>(
    ctx: PlatformContext,
    fn: (q: Query) => Promise<T>,
    options?: TxOptions,
  ): Promise<T>;
  close(): Promise<void>;
}

const PLATFORM_APPEND =
  "SELECT out_seq::text AS seq FROM app.platform_audit_append($1, $2, $3::bigint, $4, $5::uuid, $6, $7::jsonb, $8, $9::uuid, NULL, $10)";

export function createPlatformDb(cfg: DbConfig, options: { max?: number } = {}): PlatformDb {
  const pool = new pg.Pool({
    host: cfg.host,
    port: cfg.port,
    database: cfg.database,
    user: cfg.user,
    password: cfg.password,
    max: options.max ?? 2,
    application_name: "humanagi-provision",
    ssl: {
      ca: readFileSync(cfg.caFile),
      rejectUnauthorized: true,
      servername: cfg.host,
      minVersion: "TLSv1.3",
    },
  });
  pool.on("error", () => undefined);

  function platformTx<T>(
    ctx: PlatformContext,
    fn: (q: Query) => Promise<T>,
    txOptions: TxOptions = {},
  ): Promise<T> {
    if (typeof ctx.requestId !== "string" || ctx.requestId === "") {
      return Promise.reject(new Error("Request ID missing"));
    }
    if (ctx.actor.kind !== "system") {
      // F-04's commands run from the command line, where no one is signed in
      // (Technical Plan §13); F-39's screen adds the person actor.
      return Promise.reject(new Error("platformTx supports the system actor only"));
    }
    return runAuditedTx(
      pool,
      {
        begin: "BEGIN",
        async setup() {
          // The platform role has no tenant context; actor and request ID go
          // with each append instead.
        },
        async append(client, entry) {
          const rows = await client.query<{ seq: string }>(PLATFORM_APPEND, [
            entry.action,
            entry.stage,
            entry.correlatesSeq === null ? null : entry.correlatesSeq.toString(),
            entry.targetKind,
            entry.targetId,
            entry.reason,
            JSON.stringify(entry.details),
            ctx.actor.kind,
            null,
            ctx.requestId,
          ]);
          return BigInt(rows.rows[0]?.seq ?? "0");
        },
      },
      fn,
      txOptions,
    );
  }

  return { platformTx, close: () => pool.end() };
}

// Typed helpers for provisioning; each runs on the platform transaction's Query.

export interface TenantRow {
  id: string;
  name: string;
  status: string;
}

export async function platformUpsertPerson(
  q: Query,
  subject: string,
  name: string,
  email: string | null,
): Promise<string> {
  const rows = await q.query<{ id: string }>(
    "SELECT out_id AS id FROM app.upsert_person($1, $2, $3)",
    [subject, name, email],
  );
  const id = rows[0]?.id;
  if (!id) throw new Error("upsert_person returned no row");
  return id;
}

export async function findTenantByOrg(q: Query, orgId: string): Promise<TenantRow | null> {
  const rows = await q.query<TenantRow>(
    "SELECT id, name, status FROM app.tenants WHERE keycloak_org_id = $1",
    [orgId],
  );
  return rows[0] ?? null;
}

export async function insertTenant(q: Query, name: string, orgId: string): Promise<string> {
  const rows = await q.query<{ id: string }>(
    "INSERT INTO app.tenants (name, keycloak_org_id, status) VALUES ($1, $2, 'provisioning') RETURNING id",
    [name, orgId],
  );
  const id = rows[0]?.id;
  if (!id) throw new Error("tenant insert returned no row");
  return id;
}

/** Sets the tenant's email domains (F-31 decision 19); answers whether they changed. */
export async function setTenantEmailDomains(
  q: Query,
  tenantId: string,
  domains: readonly string[],
): Promise<boolean> {
  const rows = await q.query<{ id: string }>(
    `UPDATE app.tenants SET email_domains = $2
     WHERE id = $1 AND email_domains IS DISTINCT FROM $2::text[]
     RETURNING id`,
    [tenantId, domains],
  );
  return rows.length > 0;
}

export async function setTenantActive(q: Query, tenantId: string): Promise<void> {
  await q.query("UPDATE app.tenants SET status = 'active' WHERE id = $1", [tenantId]);
}

/** Whether the tenant's audit chain is open (the platform row that opened it exists). */
export async function chainOpened(q: Query, tenantId: string): Promise<boolean> {
  const rows = await q.query<{ opened: boolean }>(
    "SELECT EXISTS (SELECT 1 FROM app.platform_audit_events WHERE action = 'audit.tenant_chain.opened' AND target_id = $1) AS opened",
    [tenantId],
  );
  return rows[0]?.opened === true;
}

export async function openTenantChain(
  q: Query,
  tenantId: string,
  requestId: string,
): Promise<void> {
  await q.query("SELECT app.audit_open_tenant_chain($1, 'system', NULL, $2)", [
    tenantId,
    requestId,
  ]);
}

export async function provisionTenantAdmin(
  q: Query,
  tenantId: string,
  personId: string,
  requestId: string,
): Promise<void> {
  await q.query("SELECT app.provision_tenant_admin($1, $2, $3)", [tenantId, personId, requestId]);
}

export async function sessionDeleteByPerson(q: Query, personId: string): Promise<number> {
  const rows = await q.query<{ n: number }>("SELECT app.session_delete_by_person($1) AS n", [
    personId,
  ]);
  return rows[0]?.n ?? 0;
}

export async function insertPlatformGrant(q: Query, personId: string): Promise<boolean> {
  const rows = await q.query<{ person_id: string }>(
    "INSERT INTO app.platform_grants (person_id, role) VALUES ($1, 'super_admin') ON CONFLICT (person_id) DO NOTHING RETURNING person_id",
    [personId],
  );
  return rows.length > 0;
}

export async function setCodeExpiry(q: Query, personId: string, expiresAt: Date): Promise<void> {
  await q.query("UPDATE app.persons SET code_expires_at = $2 WHERE id = $1", [personId, expiresAt]);
}

export async function findPersonsByEmail(
  q: Query,
  email: string,
): Promise<{ id: string; subject: string }[]> {
  return q.query<{ id: string; subject: string }>(
    "SELECT id, keycloak_subject AS subject FROM app.persons WHERE lower(email) = lower($1) ORDER BY id",
    [email],
  );
}

export { isUuid };

/** Whether the person holds the super admin grant (provisioning reads it directly). */
export async function holdsSuperAdmin(q: Query, personId: string): Promise<boolean> {
  const rows = await q.query<{ held: boolean }>(
    "SELECT EXISTS (SELECT 1 FROM app.platform_grants WHERE person_id = $1) AS held",
    [personId],
  );
  return rows[0]?.held === true;
}
