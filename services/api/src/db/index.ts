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
 * verifier use.
 */
import { readFileSync } from "node:fs";
import pg from "pg";
import { checkEntry, type AuditEntry, type CheckedEntry } from "../audit/entry.js";
import type { DbConfig } from "../config.js";
import {
  AuditMissing,
  AuditWriteFailed,
  commitError,
  TenantContextMissing,
  TransactionControlRefused,
} from "./errors.js";

export { isTenantContextError, TenantContextMissing } from "./errors.js";
export type { AuditEntry } from "../audit/entry.js";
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

export interface TxOptions {
  /** A fixed reason for a change with nothing to audit (the anchor runner, the verifier, test fixtures). */
  auditExempt?: string;
}

/** The appended row of a queued entry; `seq` is readable only after the commit. */
export interface AuditRef {
  readonly seq: bigint;
}

/** What a transaction callback may do: parameterised queries, returning rows, and audit entries. */
export interface Query {
  query<R extends object = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<R[]>;
  audit(entry: AuditEntry): AuditRef;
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

export interface Db {
  tx<T>(ctx: TenantContext, fn: (q: Query) => Promise<T>, options?: TxOptions): Promise<T>;
  resolveTenant(orgId: string): Promise<ResolvedTenant | null>;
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

const TRANSACTION_CONTROL = new Set([
  "BEGIN",
  "START",
  "COMMIT",
  "END",
  "ROLLBACK",
  "ABORT",
  "SAVEPOINT",
  "RELEASE",
  "PREPARE",
]);

/**
 * The first keyword of a statement, upper-cased, after whitespace, `--` and
 * `/* *\/` comments and opening parentheses. Exported for the unit tests.
 */
export function firstKeyword(sql: string): string {
  let i = 0;
  for (;;) {
    while (i < sql.length && /[\s(]/.test(sql.charAt(i))) i += 1;
    if (sql.startsWith("--", i)) {
      const end = sql.indexOf("\n", i);
      i = end === -1 ? sql.length : end + 1;
    } else if (sql.startsWith("/*", i)) {
      const end = sql.indexOf("*/", i + 2);
      i = end === -1 ? sql.length : end + 2;
    } else {
      break;
    }
  }
  const match = /^[A-Za-z_]+/.exec(sql.slice(i));
  return match ? match[0].toUpperCase() : "";
}

/** A queued entry's reference; `seq` is set after COMMIT. */
class Ref implements AuditRef {
  #seq: bigint | undefined;
  #state: "pending" | "committed" | "rolled back" = "pending";
  get seq(): bigint {
    if (this.#state !== "committed" || this.#seq === undefined) {
      throw new Error(`AuditRef read before its transaction committed (${this.#state})`);
    }
    return this.#seq;
  }
  commit(seq: bigint): void {
    this.#seq = seq;
    this.#state = "committed";
  }
  rollBack(): void {
    this.#state = "rolled back";
  }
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
    if (txOptions.auditExempt !== undefined && txOptions.auditExempt.trim() === "") {
      throw new Error("auditExempt needs a reason");
    }
    const actorId = ctx.actor.kind === "person" ? (ctx.personId ?? "") : "";

    const client = await pool.connect();
    // A connection lost mid-transaction emits 'error' on the checked-out client;
    // without a listener Node would crash. The failing query reports it instead.
    const onClientError = (): void => undefined;
    client.on("error", onClientError);
    let open = true;
    const queued: { entry: CheckedEntry; ref: Ref }[] = [];
    const q: Query = {
      async query<R extends object>(sql: string, params?: unknown[]): Promise<R[]> {
        if (!open) throw new Error("Query used after its transaction ended");
        if (TRANSACTION_CONTROL.has(firstKeyword(sql))) {
          throw new TransactionControlRefused(
            "Transaction control belongs to db.tx; handler code cannot run it",
          );
        }
        // The extended protocol refuses more than one statement per call, so a
        // statement cannot hide a COMMIT behind a semicolon.
        const config = { text: sql, values: params ?? [], queryMode: "extended" } as pg.QueryConfig;
        const result = await client.query<R>(config);
        return result.rows;
      },
      audit(entry: AuditEntry): AuditRef {
        if (!open) throw new Error("Query used after its transaction ended");
        const ref = new Ref();
        queued.push({ entry: checkEntry(entry), ref });
        return ref;
      },
    };

    let discard = false;
    let committing = false;
    try {
      await client.query(TX_PRELUDE);
      await client.query(TX_CONTEXT, [
        ctx.tenantId,
        ctx.requestId,
        ctx.personId ?? "",
        ctx.actor.kind,
        actorId,
      ]);
      const value = await fn(q);
      open = false;

      // No change without an entry: a written or locked row assigns a transaction ID.
      const wrote = await client.query<{ wrote: boolean }>(
        "SELECT pg_current_xact_id_if_assigned() IS NOT NULL AS wrote",
      );
      if (wrote.rows[0]?.wrote && queued.length === 0 && txOptions.auditExempt === undefined) {
        throw new AuditMissing("The transaction changed data without an audit entry");
      }

      // The appends come last, so the head lock is held only until the commit.
      const seqs: bigint[] = [];
      for (const { entry } of queued) {
        try {
          const rows = await client.query<{ seq: string }>(APPEND, [
            entry.action,
            entry.stage,
            entry.correlatesSeq === null ? null : entry.correlatesSeq.toString(),
            entry.targetKind,
            entry.targetId,
            entry.reason,
            JSON.stringify(entry.details),
          ]);
          seqs.push(BigInt(rows.rows[0]?.seq ?? "0"));
        } catch (err) {
          throw new AuditWriteFailed("The audit entry could not be written", { cause: err });
        }
      }

      committing = true;
      try {
        await client.query("COMMIT");
      } catch (err) {
        throw commitError(err);
      }
      queued.forEach(({ ref }, i) => ref.commit(seqs[i] ?? 0n));
      return value;
    } catch (err) {
      open = false;
      for (const { ref } of queued) ref.rollBack();
      if (!committing) {
        try {
          await client.query("ROLLBACK");
        } catch {
          // The connection is unusable; it is destroyed instead of returned to the pool.
          discard = true;
        }
      } else {
        discard = true;
      }
      throw err;
    } finally {
      open = false;
      client.removeListener("error", onClientError);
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
  };
}
