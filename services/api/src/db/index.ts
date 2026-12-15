/**
 * The only module that talks to PostgreSQL (F-03, ADR-0037). Tenant tables are
 * reachable only through `tx`, which opens a transaction, switches to the
 * tenant role and sets the tenant for that transaction alone. The pool is never
 * exported; outside `tx`, the database refuses tenant tables (permission denied).
 *
 * F-05 adds the audit write path (design docs/designs/F-05-audit-log.md, §5):
 * the transaction's actor, `q.audit`, the commit check (no change without an
 * audit entry) and a statement guard that keeps handler code from ending the
 * transaction; and the reads and status writes the anchor runner and the
 * verifier use. F-04 adds the sign-in and session lookups the API makes through
 * narrow SECURITY DEFINER functions (design docs/designs/F-04-keycloak-login.md,
 * Technical Plan §6). The transaction core lives in `audited-tx.ts`, shared
 * with the platform transaction in `platform.ts`.
 */
import { readFileSync } from "node:fs";
import pg from "pg";
import type { DbConfig } from "../config.js";
import { runAuditedTx, type Query, type TxOptions } from "./audited-tx.js";
import { LockPoolBusy, TenantContextMissing } from "./errors.js";

export { isTenantContextError, LockPoolBusy, TenantContextMissing } from "./errors.js";
export type { AuditEntry } from "../audit/entry.js";
export { firstKeyword } from "./audited-tx.js";
export type { AuditRef, Query, TxOptions } from "./audited-tx.js";
export type { Stage } from "../audit/actions.js";

/** Who makes the change. Later items add their kinds (F-08, F-21, F-24, F-40). */
export type Actor = { kind: "person" } | { kind: "system" };

export interface TenantContext {
  tenantId: string;
  requestId: string;
  /** The person, for `app.current_grants()`; a `person` actor takes its ID from here. */
  personId?: string;
  actor: Actor;
}

export interface ResolvedTenant {
  tenantId: string;
  status: string;
}

export type BreakReason =
  | "seq_gap"
  | "link_mismatch"
  | "hash_mismatch"
  | "unknown_hash_version"
  | "cross_anchor_missing"
  | "head_mismatch"
  | "truncated"
  | "anchor_mismatch";

/** A chain's head and its verification status (display and alerting only). */
export interface ChainStatus {
  seq: bigint;
  hash: Buffer;
  verifiedSeq: bigint;
  verifiedAt: Date | null;
  state: "ok" | "broken";
  brokenAtSeq: bigint | null;
  brokenReason: BreakReason | null;
}

export interface StatusUpdate {
  verifiedSeq: bigint;
  state: "ok" | "broken";
  brokenAtSeq?: bigint;
  brokenReason?: BreakReason;
}

/** One audit row, cast so the TypeScript hash sees exactly what the database hashed. */
export interface AuditRow {
  seq: bigint;
  hashVersion: number;
  recordedAtUs: bigint;
  actorKind: string;
  actorId: string | null;
  onBehalfOf: string | null;
  requestId: string;
  action: string;
  stage: string;
  correlatesSeq: bigint | null;
  targetKind: string;
  targetId: string | null;
  reason: string | null;
  detailsText: string;
  prevHash: Buffer;
  hash: Buffer;
}

export interface ChainEntry {
  tenantId: string;
  inTenants: boolean;
  openedSeq: bigint | null;
}

/** A console session row (Technical Plan §1). */
export interface SessionRow {
  personId: string;
  authority: "platform" | "tenant";
  tenantId: string | null;
  orgAlias: string | null;
  kcSid: string;
  stepUpAt: Date | null;
  createdAt: Date;
  lastActiveAt: Date;
  expiresAt: Date;
}

export interface NewSession {
  idHash: Buffer;
  personId: string;
  authority: "platform" | "tenant";
  tenantId: string | null;
  orgAlias: string | null;
  kcSid: string;
  stepUpAt: Date | null;
  now: Date;
  expiresAt: Date;
}

export interface SessionPerson {
  id: string;
  name: string;
  email: string | null;
}

export interface Settings {
  theme: "dark" | "light";
  navCollapsed: boolean;
}

export interface Db {
  tx<T>(ctx: TenantContext, fn: (q: Query) => Promise<T>, options?: TxOptions): Promise<T>;
  resolveTenant(orgId: string): Promise<ResolvedTenant | null>;
  // Sign-in and sessions (F-04, Technical Plan §6). Each runs on its own pool connection.
  upsertPerson(
    subject: string,
    name: string,
    email: string | null,
  ): Promise<{ personId: string; codeExpiresAt: Date | null }>;
  personCodeUsed(personId: string): Promise<void>;
  tenantSummary(tenantId: string): Promise<{ name: string; status: string } | null>;
  platformGrantOf(personId: string): Promise<boolean>;
  sessionCreate(session: NewSession): Promise<void>;
  sessionGet(idHash: Buffer): Promise<SessionRow | null>;
  sessionTouch(idHash: Buffer, now: Date): Promise<void>;
  sessionDelete(idHash: Buffer): Promise<void>;
  sessionSweep(now: Date, idleS: number): Promise<number>;
  /** The session's person (name and email for `/v1/me`), found by the session, never by ID. */
  sessionPerson(idHash: Buffer): Promise<SessionPerson | null>;
  settingsGet(idHash: Buffer): Promise<Settings | null>;
  settingsPut(idHash: Buffer, settings: Settings, now: Date): Promise<void>;
  ping(): Promise<void>;
  close(): Promise<void>;
  // For the anchor runner and the verifier (F-05, Technical Plan §7 and §8).
  auditChains(): Promise<ChainEntry[]>;
  auditChainStatus(tenantId: string, requestId?: string): Promise<ChainStatus | null>;
  auditPage(
    tenantId: string,
    afterSeq: bigint,
    limit: number,
    requestId?: string,
  ): Promise<AuditRow[]>;
  auditRowsAt(tenantId: string, seqs: bigint[], requestId?: string): Promise<Map<bigint, Buffer>>;
  recordAuditStatus(tenantId: string, status: StatusUpdate, requestId?: string): Promise<void>;
  platformAuditStatus(): Promise<ChainStatus>;
  platformAuditPage(afterSeq: bigint, limit: number): Promise<AuditRow[]>;
  platformAuditRowsAt(seqs: bigint[]): Promise<Map<bigint, Buffer>>;
  recordPlatformAuditStatus(status: StatusUpdate): Promise<void>;
  withExclusiveRun<T>(key: string, fn: () => Promise<T>): Promise<T | null>;
  // Users, roles and sites (F-31, Technical Plan §2, §4, §8).
  /** Whether a person with this email holds a platform grant (a super admin is never invited). */
  platformGrantForEmail(email: string): Promise<boolean>;
  /** Every active tenant and its Keycloak organization, for the repair step. */
  repairTenants(): Promise<{ tenantId: string; orgId: string }[]>;
  /**
   * Runs `fn` holding the email lock `key`, on a connection from the separate
   * lock pool. Never waits for the lock: answers "busy" when another session
   * holds it. Throws LockPoolBusy when the lock pool has no free connection.
   */
  withEmailLock<T>(key: string, fn: () => Promise<T>): Promise<T | "busy">;
}

export interface DbOptions {
  /** Called when an idle pooled connection fails; pg discards it and opens a new one later. */
  onIdleError?: (err: Error) => void;
  /** Pool size. */
  max?: number;
  /** Size of the separate pool that holds email locks (F-31 §4); default 4. */
  lockConnections?: number;
}

/**
 * The first statement of every tenant transaction. `SET LOCAL ROLE` ends with
 * the transaction, so a pooled connection is back to `humanagi_api`, with no
 * access to tenant tables, as soon as the transaction commits or rolls back.
 * Exported for the database tests only.
 */
export const TX_PRELUDE = "BEGIN; SET LOCAL ROLE humanagi_tenant_rw";
const TX_CONTEXT =
  "SELECT set_config('app.tenant_id', $1, true), set_config('app.request_id', $2, true), set_config('app.person_id', $3, true), set_config('app.actor_kind', $4, true), set_config('app.actor_id', $5, true), set_config('app.on_behalf_of', '', true)";
const APPEND =
  "SELECT out_seq::text AS seq FROM app.audit_append($1, $2, $3::bigint, $4, $5::uuid, $6, $7::jsonb)";
// Output names shadow columns in ORDER BY, so queries using these order by e.seq.
const ROW_COLUMNS = `seq::text AS seq, hash_version, ((extract(epoch FROM recorded_at) * 1000000)::bigint)::text AS recorded_at_us,
  actor_kind, actor_id, on_behalf_of, request_id, action, stage, correlates_seq::text AS correlates_seq,
  target_kind, target_id, reason, details::text AS details_text, prev_hash, hash`;
const STATUS_COLUMNS =
  "out_seq::text AS seq, out_hash AS hash, out_verified_seq::text AS verified_seq, out_verified_at AS verified_at, out_state AS state, out_broken_at_seq::text AS broken_at_seq, out_broken_reason AS broken_reason";

const RUNNER_REQUEST = "audit-runner";
const BOOKKEEPING = "audit status bookkeeping";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID.test(value);
}

const toBigint = (v: string | null): bigint | null => (v === null ? null : BigInt(v));

interface RawRow {
  seq: string;
  hash_version: number;
  recorded_at_us: string;
  actor_kind: string;
  actor_id: string | null;
  on_behalf_of: string | null;
  request_id: string;
  action: string;
  stage: string;
  correlates_seq: string | null;
  target_kind: string;
  target_id: string | null;
  reason: string | null;
  details_text: string;
  prev_hash: Buffer;
  hash: Buffer;
}

function toAuditRow(r: RawRow): AuditRow {
  return {
    seq: BigInt(r.seq),
    hashVersion: r.hash_version,
    recordedAtUs: BigInt(r.recorded_at_us),
    actorKind: r.actor_kind,
    actorId: r.actor_id,
    onBehalfOf: r.on_behalf_of,
    requestId: r.request_id,
    action: r.action,
    stage: r.stage,
    correlatesSeq: toBigint(r.correlates_seq),
    targetKind: r.target_kind,
    targetId: r.target_id,
    reason: r.reason,
    detailsText: r.details_text,
    prevHash: r.prev_hash,
    hash: r.hash,
  };
}

interface RawStatus {
  seq: string;
  hash: Buffer;
  verified_seq: string;
  verified_at: Date | null;
  state: "ok" | "broken";
  broken_at_seq: string | null;
  broken_reason: BreakReason | null;
}

function toStatus(r: RawStatus): ChainStatus {
  return {
    seq: BigInt(r.seq),
    hash: r.hash,
    verifiedSeq: BigInt(r.verified_seq),
    verifiedAt: r.verified_at,
    state: r.state,
    brokenAtSeq: toBigint(r.broken_at_seq),
    brokenReason: r.broken_reason,
  };
}

function statusParams(s: StatusUpdate): unknown[] {
  return [
    s.verifiedSeq.toString(),
    s.state,
    s.brokenAtSeq === undefined ? null : s.brokenAtSeq.toString(),
    s.brokenReason ?? null,
  ];
}

export function createDb(cfg: DbConfig, options: DbOptions = {}): Db {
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
    max: options.max ?? 10,
    application_name: "humanagi-api",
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
    const actorId = ctx.actor.kind === "person" ? (ctx.personId ?? "") : "";
    return runAuditedTx(
      pool,
      {
        begin: TX_PRELUDE,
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

  async function resolveTenant(orgId: string): Promise<ResolvedTenant | null> {
    const result = await pool.query<{ tenant_id: string; status: string }>(
      "SELECT tenant_id, status FROM app.resolve_tenant($1)",
      [orgId],
    );
    const row = result.rows[0];
    return row ? { tenantId: row.tenant_id, status: row.status } : null;
  }

  // Sign-in and sessions (F-04, Technical Plan §6) ----------------------------

  async function upsertPerson(subject: string, name: string, email: string | null) {
    const result = await pool.query<{ id: string; code_expires_at: Date | null }>(
      "SELECT out_id AS id, out_code_expires_at AS code_expires_at FROM app.upsert_person($1, $2, $3)",
      [subject, name, email],
    );
    const row = result.rows[0];
    if (!row) throw new Error("upsert_person returned no row");
    return { personId: row.id, codeExpiresAt: row.code_expires_at };
  }

  async function personCodeUsed(personId: string): Promise<void> {
    await pool.query("SELECT app.person_code_used($1)", [personId]);
  }

  async function tenantSummary(tenantId: string) {
    const result = await pool.query<{ name: string; status: string }>(
      "SELECT out_name AS name, out_status AS status FROM app.tenant_summary($1)",
      [tenantId],
    );
    return result.rows[0] ?? null;
  }

  async function platformGrantOf(personId: string): Promise<boolean> {
    const result = await pool.query<{ held: boolean }>("SELECT app.platform_grant_of($1) AS held", [
      personId,
    ]);
    return result.rows[0]?.held === true;
  }

  async function sessionCreate(s: NewSession): Promise<void> {
    await pool.query("SELECT app.session_create($1, $2, $3, $4, $5, $6, $7, $8, $9)", [
      s.idHash,
      s.personId,
      s.authority,
      s.tenantId,
      s.orgAlias,
      s.kcSid,
      s.stepUpAt,
      s.now,
      s.expiresAt,
    ]);
  }

  async function sessionGet(idHash: Buffer): Promise<SessionRow | null> {
    const result = await pool.query<{
      person_id: string;
      authority: "platform" | "tenant";
      session_tenant_id: string | null;
      session_org_alias: string | null;
      kc_sid: string;
      step_up_at: Date | null;
      created_at: Date;
      last_active_at: Date;
      expires_at: Date;
    }>(
      "SELECT person_id, authority, session_tenant_id, session_org_alias, kc_sid, step_up_at, created_at, last_active_at, expires_at FROM app.session_get($1)",
      [idHash],
    );
    const r = result.rows[0];
    if (!r) return null;
    return {
      personId: r.person_id,
      authority: r.authority,
      tenantId: r.session_tenant_id,
      orgAlias: r.session_org_alias,
      kcSid: r.kc_sid,
      stepUpAt: r.step_up_at,
      createdAt: r.created_at,
      lastActiveAt: r.last_active_at,
      expiresAt: r.expires_at,
    };
  }

  async function sessionTouch(idHash: Buffer, now: Date): Promise<void> {
    await pool.query("SELECT app.session_touch($1, $2)", [idHash, now]);
  }

  async function sessionDelete(idHash: Buffer): Promise<void> {
    await pool.query("SELECT app.session_delete($1)", [idHash]);
  }

  async function sessionSweep(now: Date, idleS: number): Promise<number> {
    const result = await pool.query<{ n: number }>("SELECT app.session_sweep($1, $2) AS n", [
      now,
      idleS,
    ]);
    return result.rows[0]?.n ?? 0;
  }

  async function sessionPerson(idHash: Buffer): Promise<SessionPerson | null> {
    const result = await pool.query<{ id: string; name: string; email: string | null }>(
      "SELECT out_id AS id, out_name AS name, out_email AS email FROM app.session_person($1)",
      [idHash],
    );
    return result.rows[0] ?? null;
  }

  async function settingsGet(idHash: Buffer): Promise<Settings | null> {
    const result = await pool.query<{ theme: "dark" | "light"; nav_collapsed: boolean }>(
      "SELECT out_theme AS theme, out_nav_collapsed AS nav_collapsed FROM app.settings_get($1)",
      [idHash],
    );
    const r = result.rows[0];
    return r ? { theme: r.theme, navCollapsed: r.nav_collapsed } : null;
  }

  async function settingsPut(idHash: Buffer, s: Settings, now: Date): Promise<void> {
    await pool.query("SELECT app.settings_put($1, $2, $3, $4)", [
      idHash,
      s.theme,
      s.navCollapsed,
      now,
    ]);
  }

  async function ping(): Promise<void> {
    await pool.query("SELECT 1");
  }

  async function close(): Promise<void> {
    await Promise.all([pool.end(), lockPool?.end()]);
  }

  // The anchor runner and the verifier (Technical Plan §7, §8) ---------------

  const system = (tenantId: string, requestId: string): TenantContext => ({
    tenantId,
    requestId,
    actor: { kind: "system" },
  });

  async function auditChains(): Promise<ChainEntry[]> {
    const result = await pool.query<{
      tenant_id: string;
      in_tenants: boolean;
      opened_seq: string | null;
    }>(
      "SELECT out_tenant_id AS tenant_id, out_in_tenants AS in_tenants, out_opened_seq::text AS opened_seq FROM app.audit_chains()",
    );
    return result.rows.map((r) => ({
      tenantId: r.tenant_id,
      inTenants: r.in_tenants,
      openedSeq: toBigint(r.opened_seq),
    }));
  }

  function auditChainStatus(tenantId: string, requestId = RUNNER_REQUEST) {
    return tx(system(tenantId, requestId), async (q) => {
      const rows = await q.query<RawStatus>(
        `SELECT ${STATUS_COLUMNS} FROM app.audit_chain_status()`,
      );
      return rows[0] ? toStatus(rows[0]) : null;
    });
  }

  function auditPage(
    tenantId: string,
    afterSeq: bigint,
    limit: number,
    requestId = RUNNER_REQUEST,
  ) {
    return tx(system(tenantId, requestId), async (q) => {
      const rows = await q.query<RawRow>(
        `SELECT ${ROW_COLUMNS} FROM app.audit_events e WHERE e.seq > $1::bigint ORDER BY e.seq LIMIT $2`,
        [afterSeq.toString(), Math.min(Math.max(limit, 1), 1000)],
      );
      return rows.map(toAuditRow);
    });
  }

  function auditRowsAt(tenantId: string, seqs: bigint[], requestId = RUNNER_REQUEST) {
    return tx(system(tenantId, requestId), async (q) => {
      const rows = await q.query<{ seq: string; hash: Buffer }>(
        "SELECT seq::text AS seq, hash FROM app.audit_events WHERE seq = ANY ($1::bigint[])",
        [seqs.map(String)],
      );
      return new Map(rows.map((r) => [BigInt(r.seq), r.hash]));
    });
  }

  async function recordAuditStatus(
    tenantId: string,
    status: StatusUpdate,
    requestId = RUNNER_REQUEST,
  ): Promise<void> {
    await tx(
      system(tenantId, requestId),
      (q) =>
        q.query(
          "SELECT app.audit_record_status($1::bigint, $2, $3::bigint, $4)",
          statusParams(status),
        ),
      { auditExempt: BOOKKEEPING },
    );
  }

  async function platformAuditStatus(): Promise<ChainStatus> {
    const result = await pool.query<RawStatus>(
      `SELECT ${STATUS_COLUMNS} FROM app.platform_audit_status()`,
    );
    const row = result.rows[0];
    if (!row) throw new Error("The platform audit chain is not opened");
    return toStatus(row);
  }

  async function platformAuditPage(afterSeq: bigint, limit: number): Promise<AuditRow[]> {
    const result = await pool.query<RawRow>(
      `SELECT out_seq AS seq, out_hash_version AS hash_version, out_recorded_at_us AS recorded_at_us,
         out_actor_kind AS actor_kind, out_actor_id AS actor_id, out_on_behalf_of AS on_behalf_of,
         out_request_id AS request_id, out_action AS action, out_stage AS stage,
         out_correlates_seq AS correlates_seq, out_target_kind AS target_kind, out_target_id AS target_id,
         out_reason AS reason, out_details_text AS details_text, out_prev_hash AS prev_hash, out_hash AS hash
       FROM app.platform_audit_page($1::bigint, $2)`,
      [afterSeq.toString(), limit],
    );
    return result.rows.map(toAuditRow);
  }

  async function platformAuditRowsAt(seqs: bigint[]): Promise<Map<bigint, Buffer>> {
    const result = await pool.query<{ seq: string; hash: Buffer }>(
      "SELECT out_seq::text AS seq, out_hash AS hash FROM app.platform_audit_rows_at($1::bigint[])",
      [seqs.map(String)],
    );
    return new Map(result.rows.map((r) => [BigInt(r.seq), r.hash]));
  }

  async function recordPlatformAuditStatus(status: StatusUpdate): Promise<void> {
    await pool.query(
      "SELECT app.platform_audit_record_status($1::bigint, $2, $3::bigint, $4)",
      statusParams(status),
    );
  }

  // Users, roles and sites (F-31) --------------------------------------------

  async function platformGrantForEmail(email: string): Promise<boolean> {
    const result = await pool.query<{ held: boolean }>(
      "SELECT app.platform_grant_for_email($1) AS held",
      [email],
    );
    return result.rows[0]?.held === true;
  }

  async function repairTenants(): Promise<{ tenantId: string; orgId: string }[]> {
    const result = await pool.query<{ tenant_id: string; org_id: string }>(
      "SELECT out_tenant_id AS tenant_id, out_org_id AS org_id FROM app.repair_tenants()",
    );
    return result.rows.map((r) => ({ tenantId: r.tenant_id, orgId: r.org_id }));
  }

  // The email locks live on their own small pool, so slow broker calls under a
  // lock never hold the main pool's connections (F-31 §4).
  let lockPool: pg.Pool | undefined;
  function lockPoolOf(): pg.Pool {
    lockPool ??= (() => {
      const lp = new pg.Pool({
        ...poolConfig,
        max: options.lockConnections ?? 4,
        connectionTimeoutMillis: 1000,
        application_name: "humanagi-api-locks",
      });
      lp.on("error", (err) => options.onIdleError?.(err));
      return lp;
    })();
    return lockPool;
  }

  async function withEmailLock<T>(key: string, fn: () => Promise<T>): Promise<T | "busy"> {
    let client: pg.PoolClient;
    try {
      client = await lockPoolOf().connect();
    } catch (err) {
      throw new LockPoolBusy("No connection free for an email lock", { cause: err });
    }
    let discard = false;
    try {
      const locked = await client.query<{ locked: boolean }>(
        "SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS locked",
        [key],
      );
      if (!locked.rows[0]?.locked) return "busy";
      try {
        return await fn();
      } finally {
        try {
          await client.query("SELECT pg_advisory_unlock(hashtextextended($1, 0))", [key]);
        } catch {
          // A destroyed connection releases its session locks.
          discard = true;
        }
      }
    } finally {
      client.release(discard);
    }
  }

  async function withExclusiveRun<T>(key: string, fn: () => Promise<T>): Promise<T | null> {
    const client = await pool.connect();
    let discard = false;
    try {
      const locked = await client.query<{ locked: boolean }>(
        "SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS locked",
        [key],
      );
      if (!locked.rows[0]?.locked) return null;
      try {
        return await fn();
      } finally {
        try {
          await client.query("SELECT pg_advisory_unlock(hashtextextended($1, 0))", [key]);
        } catch {
          // A lost connection releases the session lock itself.
          discard = true;
        }
      }
    } finally {
      client.release(discard);
    }
  }

  return {
    tx,
    resolveTenant,
    upsertPerson,
    personCodeUsed,
    tenantSummary,
    platformGrantOf,
    sessionCreate,
    sessionGet,
    sessionTouch,
    sessionDelete,
    sessionSweep,
    sessionPerson,
    settingsGet,
    settingsPut,
    ping,
    close,
    auditChains,
    auditChainStatus,
    auditPage,
    auditRowsAt,
    recordAuditStatus,
    platformAuditStatus,
    platformAuditPage,
    platformAuditRowsAt,
    recordPlatformAuditStatus,
    withExclusiveRun,
    platformGrantForEmail,
    repairTenants,
    withEmailLock,
  };
}
