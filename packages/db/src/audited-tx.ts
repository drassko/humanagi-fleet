/**
 * The transaction core shared by the tenant entry point (`db.tx`, F-03/F-05)
 * and the platform transaction (`platformDb.platformTx`, F-04): the statement
 * guard, queued audit entries, the commit check (no change without an entry),
 * the appends as the last statements, and commit-outcome handling.
 */
import type pg from "pg";
import { checkEntry, type AuditEntry, type CheckedEntry } from "./audit/entry.js";
import {
  AuditMissing,
  AuditWriteFailed,
  commitError,
  TransactionControlRefused,
} from "./errors.js";

/** The appended row of a queued entry; `seq` is readable only after the commit. */
export interface AuditRef {
  readonly seq: bigint;
}

/**
 * What a transaction callback may do: parameterised queries, returning rows,
 * audit entries, and work to run after the commit. A `Query` is also a `LiveTx`
 * (`@humanagi/shared/live`, F-09).
 */
export interface Query {
  query<R extends object = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<R[]>;
  audit(entry: AuditEntry): AuditRef;
  /**
   * Runs `fn` after the transaction commits, in the order registered; never if
   * it rolls back. The change is already committed when `fn` runs, so an error
   * from `fn` is reported to `onAfterCommitError` and never thrown (F-09).
   */
  afterCommit(fn: () => void): void;
  /**
   * Runs `fn` after the queued audit rows are appended and before COMMIT, in
   * the same transaction, with each row's sequence number readable through
   * `seqOf` (F-08: a command row records its `requested` row). An error from
   * `fn` rolls the whole transaction back, audit rows included.
   */
  afterAudit(fn: (tail: AuditTail) => Promise<void>): void;
}

/** What an afterAudit callback may do: queries, and read the appended rows' numbers. */
export interface AuditTail {
  query<R extends object = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<R[]>;
  seqOf(ref: AuditRef): bigint;
}

export interface TxOptions {
  /** A fixed reason for a change with nothing to audit (the anchor runner, the verifier, test fixtures). */
  auditExempt?: string;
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

export interface AuditedTxSpec {
  /** The opening statements (BEGIN and, for tenants, the role switch). */
  begin: string;
  /** Sets the transaction's context after `begin`. */
  setup(client: pg.PoolClient): Promise<void>;
  /** Appends one checked entry and returns its sequence number. */
  append(client: pg.PoolClient, entry: CheckedEntry): Promise<bigint>;
  /** Receives an error thrown by an afterCommit callback (logged by the caller). */
  onAfterCommitError?: (err: unknown) => void;
}

export async function runAuditedTx<T>(
  pool: pg.Pool,
  spec: AuditedTxSpec,
  fn: (q: Query) => Promise<T>,
  txOptions: TxOptions = {},
): Promise<T> {
  if (txOptions.auditExempt !== undefined && txOptions.auditExempt.trim() === "") {
    throw new Error("auditExempt needs a reason");
  }
  const client = await pool.connect();
  // A connection lost mid-transaction emits 'error' on the checked-out client;
  // without a listener Node would crash. The failing query reports it instead.
  const onClientError = (): void => undefined;
  client.on("error", onClientError);
  let open = true;
  const queued: { entry: CheckedEntry; ref: Ref }[] = [];
  const afterCommit: (() => void)[] = [];
  const afterAudit: ((tail: AuditTail) => Promise<void>)[] = [];
  let tailOpen = false;
  async function guarded<R extends object>(sql: string, params?: unknown[]): Promise<R[]> {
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
  }
  const q: Query = {
    async query<R extends object>(sql: string, params?: unknown[]): Promise<R[]> {
      if (!open) throw new Error("Query used after its transaction ended");
      return guarded<R>(sql, params);
    },
    audit(entry: AuditEntry): AuditRef {
      if (!open) throw new Error("Query used after its transaction ended");
      const ref = new Ref();
      queued.push({ entry: checkEntry(entry), ref });
      return ref;
    },
    afterCommit(fn: () => void): void {
      if (!open) throw new Error("Query used after its transaction ended");
      afterCommit.push(fn);
    },
    afterAudit(fn: (tail: AuditTail) => Promise<void>): void {
      if (!open) throw new Error("Query used after its transaction ended");
      afterAudit.push(fn);
    },
  };

  let discard = false;
  let committing = false;
  try {
    await client.query(spec.begin);
    await spec.setup(client);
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
        seqs.push(await spec.append(client, entry));
      } catch (err) {
        throw new AuditWriteFailed("The audit entry could not be written", { cause: err });
      }
    }

    if (afterAudit.length > 0) {
      const seqByRef = new Map<AuditRef, bigint>();
      queued.forEach(({ ref }, i) => seqByRef.set(ref, seqs[i] ?? 0n));
      tailOpen = true;
      const tail: AuditTail = {
        query: <R extends object>(sql: string, params?: unknown[]) => {
          if (!tailOpen) throw new Error("AuditTail used after its callback ended");
          return guarded<R>(sql, params);
        },
        seqOf: (ref) => {
          const seq = seqByRef.get(ref);
          if (seq === undefined) throw new Error("seqOf: not an entry of this transaction");
          return seq;
        },
      };
      try {
        for (const callback of afterAudit) await callback(tail);
      } finally {
        tailOpen = false;
      }
    }

    committing = true;
    try {
      await client.query("COMMIT");
    } catch (err) {
      throw commitError(err);
    }
    queued.forEach(({ ref }, i) => ref.commit(seqs[i] ?? 0n));
    // Committed: a failing callback must not turn this into an error, nor
    // touch the connection (F-09).
    for (const callback of afterCommit) {
      try {
        callback();
      } catch (err) {
        try {
          spec.onAfterCommitError?.(err);
        } catch {
          // Reporting must not fail the committed transaction either.
        }
      }
    }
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
