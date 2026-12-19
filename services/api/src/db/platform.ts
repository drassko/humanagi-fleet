/**
 * The platform transaction (F-04, Technical Plan §8; the F-05 line for platform
 * writers): a separate pool as `humanagi_platform`, built only by the
 * provisioning entry point. The API's `Db` has no platform path. Every platform
 * transaction that writes must queue a platform audit entry (the same commit
 * check as `db.tx`); entries are appended through `app.platform_audit_append`.
 *
 * All provisioning SQL lives here, in `src/db/`; `src/provision` calls the
 * typed helpers below, which run inside a `platformTx`.
 *
 * F-39 (Technical Plan §2): the same transaction serves the provisioning
 * broker, which logs in as `humanagi_provisioner`. That role has no table
 * grants, so the tenant helpers call the `app.prov_*` functions, and its
 * appends go through `app.prov_platform_audit_append` (`append:
 * "provisioning"`). The actor is `system` at the command line, or the signed-in
 * super admin when the console asks.
 */
import { readFileSync } from "node:fs";
import pg from "pg";
import type { DbConfig } from "../config.js";
import { ProvisionRefused } from "../provision/refused.js";
import { runAuditedTx, type Query, type TxOptions } from "./audited-tx.js";
import { isUuid } from "./index.js";
import { tryAdvisoryLock } from "./locks.js";

/** Who a platform change is recorded as: the system, or a person with a platform grant. */
export type PlatformActor = { kind: "system" } | { kind: "person"; id: string };

export interface PlatformContext {
  requestId: string;
  actor: PlatformActor;
}

export interface PlatformDb {
  platformTx<T>(
    ctx: PlatformContext,
    fn: (q: Query) => Promise<T>,
    options?: TxOptions,
  ): Promise<T>;
  /**
   * Runs `fn` under a session advisory lock on the lock pool; answers "busy"
   * when the lock is held. Never waits: throws `LockPoolBusy` when the lock
   * pool has no free connection, and an error when there is no lock pool.
   */
  withLock<T>(key: string, fn: () => Promise<T>): Promise<T | "busy">;
  close(): Promise<void>;
}

export interface PlatformDbOptions {
  /** Transaction pool size (default 2). */
  max?: number;
  /** Lock pool size (default 0: no lock pool, and `withLock` throws). */
  lockMax?: number;
  /** Default `humanagi-provision`. */
  applicationName?: string;
  /**
   * `raw` (default): appends through `app.platform_audit_append`, as the
   * command line's `humanagi_platform`. `provisioning`: through
   * `app.prov_platform_audit_append`, the only append `humanagi_provisioner`
   * may call.
   */
  append?: "raw" | "provisioning";
  /** Called when a transaction's afterCommit callback throws (F-09); the change stays committed. */
  onAfterCommitError?: (err: unknown) => void;
}

const RAW_APPEND =
  "SELECT out_seq::text AS seq FROM app.platform_audit_append($1, $2, $3::bigint, $4, $5::uuid, $6, $7::jsonb, $8, $9::uuid, NULL, $10)";
const PROVISIONING_APPEND =
  "SELECT out_seq::text AS seq FROM app.prov_platform_audit_append($1, $2, $3::bigint, $4, $5::uuid, $6, $7::jsonb, $8, $9::uuid, $10)";

export function createPlatformDb(cfg: DbConfig, options: PlatformDbOptions = {}): PlatformDb {
  const applicationName = options.applicationName ?? "humanagi-provision";
  const poolConfig: pg.PoolConfig = {
    host: cfg.host,
    port: cfg.port,
    database: cfg.database,
    user: cfg.user,
    password: cfg.password,
    ssl: {
      ca: readFileSync(cfg.caFile),
      rejectUnauthorized: true,
      servername: cfg.host,
      minVersion: "TLSv1.3",
    },
  };
  const pool = new pg.Pool({
    ...poolConfig,
    max: options.max ?? 2,
    application_name: applicationName,
  });
  pool.on("error", () => undefined);
  const lockMax = options.lockMax ?? 0;
  const lockPool =
    lockMax > 0
      ? new pg.Pool({
          ...poolConfig,
          max: lockMax,
          connectionTimeoutMillis: 1000,
          application_name: `${applicationName}-locks`,
        })
      : undefined;
  lockPool?.on("error", () => undefined);
  const appendSql = options.append === "provisioning" ? PROVISIONING_APPEND : RAW_APPEND;

  function platformTx<T>(
    ctx: PlatformContext,
    fn: (q: Query) => Promise<T>,
    txOptions: TxOptions = {},
  ): Promise<T> {
    if (typeof ctx.requestId !== "string" || ctx.requestId === "") {
      return Promise.reject(new Error("Request ID missing"));
    }
    const actor = ctx.actor;
    if (actor.kind === "person" ? !isUuid(actor.id) : actor.kind !== "system") {
      return Promise.reject(new Error("Platform actor invalid"));
    }
    const actorId = actor.kind === "person" ? actor.id : null;
    return runAuditedTx(
      pool,
      {
        begin: "BEGIN",
        ...(options.onAfterCommitError ? { onAfterCommitError: options.onAfterCommitError } : {}),
        async setup() {
          // The platform role has no tenant context; actor and request ID go
          // with each append instead.
        },
        async append(client, entry) {
          const rows = await client.query<{ seq: string }>(appendSql, [
            entry.action,
            entry.stage,
            entry.correlatesSeq === null ? null : entry.correlatesSeq.toString(),
            entry.targetKind,
            entry.targetId,
            entry.reason,
            JSON.stringify(entry.details),
            actor.kind,
            actorId,
            ctx.requestId,
          ]);
          return BigInt(rows.rows[0]?.seq ?? "0");
        },
      },
      fn,
      txOptions,
    );
  }

  function withLock<T>(key: string, fn: () => Promise<T>): Promise<T | "busy"> {
    if (lockPool === undefined) return Promise.reject(new Error("No lock pool configured"));
    return tryAdvisoryLock(lockPool, key, fn);
  }

  return {
    platformTx,
    withLock,
    close: async () => {
      await Promise.all([pool.end(), lockPool?.end()]);
    },
  };
}

// Typed helpers for provisioning; each runs on the platform transaction's Query.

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

/** A tenant as the provisioning functions return it. */
export interface TenantRow {
  id: string;
  name: string;
  orgId: string;
  status: "provisioning" | "active" | "suspended";
  emailDomains: string[];
  createdAt: Date;
}

export interface TenantListRow extends TenantRow {
  /** No active membership holds an all-sites tenant_admin grant. */
  awaitingFirstAdmin: boolean;
}

interface TenantDbRow {
  out_id: string;
  out_name: string;
  out_org_id: string;
  out_status: TenantRow["status"];
  out_email_domains: string[];
  out_created_at: Date;
}

const TENANT_COLUMNS =
  "out_id, out_name, out_org_id, out_status, out_email_domains, out_created_at";

function tenantRow(r: TenantDbRow): TenantRow {
  return {
    id: r.out_id,
    name: r.out_name,
    orgId: r.out_org_id,
    status: r.out_status,
    emailDomains: r.out_email_domains,
    createdAt: r.out_created_at,
  };
}

/** Every tenant, by name. */
export async function listTenants(q: Query): Promise<TenantListRow[]> {
  const rows = await q.query<TenantDbRow & { out_awaiting_first_admin: boolean }>(
    `SELECT ${TENANT_COLUMNS}, out_awaiting_first_admin FROM app.prov_tenants()`,
  );
  return rows.map((r) => ({ ...tenantRow(r), awaitingFirstAdmin: r.out_awaiting_first_admin }));
}

export async function tenantById(q: Query, tenantId: string): Promise<TenantRow | null> {
  const rows = await q.query<TenantDbRow>(
    `SELECT ${TENANT_COLUMNS} FROM app.prov_tenant($1::uuid)`,
    [tenantId],
  );
  return rows[0] ? tenantRow(rows[0]) : null;
}

export async function findTenantByOrg(q: Query, orgId: string): Promise<TenantRow | null> {
  const rows = await q.query<TenantDbRow>(
    `SELECT ${TENANT_COLUMNS} FROM app.prov_tenant_by_org($1)`,
    [orgId],
  );
  return rows[0] ? tenantRow(rows[0]) : null;
}

export async function insertTenant(q: Query, name: string, orgId: string): Promise<string> {
  const rows = await q.query<{ id: string }>("SELECT app.prov_insert_tenant($1, $2) AS id", [
    name,
    orgId,
  ]);
  const id = rows[0]?.id;
  if (!id) throw new Error("tenant insert returned no row");
  return id;
}

/** True for a `P0001` raised with this `humanagi:` hint. */
export function hasHint(err: unknown, hint: string): boolean {
  if (typeof err !== "object" || err === null) return false;
  const e = err as { code?: unknown; hint?: unknown };
  return e.code === "P0001" && e.hint === hint;
}

/**
 * Sets the tenant's email domains (F-31 decision 19); answers whether they
 * changed. A domain of another tenant is refused (F-39 D6).
 */
export async function setTenantEmailDomains(
  q: Query,
  tenantId: string,
  domains: readonly string[],
): Promise<boolean> {
  try {
    const rows = await q.query<{ changed: boolean }>(
      "SELECT app.prov_set_email_domains($1::uuid, $2::text[]) AS changed",
      [tenantId, domains],
    );
    return rows[0]?.changed === true;
  } catch (err) {
    if (hasHint(err, "humanagi:domain-taken")) {
      throw new ProvisionRefused("domain-taken", undefined, { cause: err });
    }
    throw err;
  }
}

/** Moves a `provisioning` tenant to `active`; answers whether it did. */
export async function setTenantActive(q: Query, tenantId: string): Promise<boolean> {
  const rows = await q.query<{ changed: boolean }>(
    "SELECT app.prov_set_tenant_active($1::uuid) AS changed",
    [tenantId],
  );
  return rows[0]?.changed === true;
}

/** Opens the tenant's audit chain as actor `system` if it is not open; answers whether it did. */
export async function openTenantChain(
  q: Query,
  tenantId: string,
  requestId: string,
): Promise<boolean> {
  const rows = await q.query<{ opened: boolean }>(
    "SELECT app.prov_open_tenant_chain($1::uuid, $2) AS opened",
    [tenantId, requestId],
  );
  return rows[0]?.opened === true;
}

export type InviteCheck = "ok" | "tenant-not-found" | "tenant-not-active" | "tenant-has-admins";

/** Whether the platform may invite a tenant admin now (F-39 D2). */
export async function inviteCheck(q: Query, tenantId: string): Promise<InviteCheck> {
  const rows = await q.query<{ result: InviteCheck }>(
    "SELECT app.prov_invite_check($1::uuid) AS result",
    [tenantId],
  );
  const result = rows[0]?.result;
  if (result === undefined) throw new Error("prov_invite_check returned no row");
  return result;
}

export interface PlatformInvitation {
  tenantId: string;
  personId: string;
  invitationId: string;
  invitedUntil: Date;
  /** The super admin who asked, or null at the command line. */
  invitedBy: string | null;
  accountCreated: boolean;
  requestId: string;
  /** The platform `requested` row this invitation belongs to. */
  platformSeq: bigint;
  reason: string | null;
}

/** Writes or renews the tenant admin's invited membership and its grant (F-39 §2). */
export async function insertPlatformInvitation(
  q: Query,
  args: PlatformInvitation,
): Promise<{ membershipId: string; outcome: "invited" | "renewed" }> {
  const rows = await q.query<{ out_membership_id: string; out_outcome: "invited" | "renewed" }>(
    `SELECT out_membership_id, out_outcome FROM app.prov_invite_tenant_admin(
       $1::uuid, $2::uuid, $3::uuid, $4::timestamptz, $5::uuid, $6, $7, $8::bigint, $9)`,
    [
      args.tenantId,
      args.personId,
      args.invitationId,
      args.invitedUntil,
      args.invitedBy,
      args.accountCreated,
      args.requestId,
      args.platformSeq.toString(),
      args.reason,
    ],
  );
  const row = rows[0];
  if (!row) throw new Error("prov_invite_tenant_admin returned no row");
  return { membershipId: row.out_membership_id, outcome: row.out_outcome };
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
