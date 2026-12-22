/**
 * The core database errors (F-03, F-05; moved to @humanagi/db by F-08, ADR-0044).
 */
/**
 * Raised before any query when a transaction is opened without a valid tenant
 * (or with an invalid person ID). The problem handler maps it to the generic
 * `internal` problem and logs `tenant_context_missing: true` (F-03, ADR-0037).
 */
export class TenantContextMissing extends Error {
  override name = "TenantContextMissing";
  readonly tenantContextMissing = true;
}

const CONTEXT_HINTS = new Set(["humanagi:tenant-context", "humanagi:person-context"]);

/**
 * True for the database's two refusals of a query without tenant context:
 * - P0001 with a humanagi hint: `app.current_tenant()` / `app.current_person()`
 *   found no setting inside the tenant role;
 * - 42501 (permission denied): a query outside `db.tx`. node-postgres does not
 *   report which table was refused, so any 42501 counts.
 */
export function isTenantContextError(err: unknown): boolean {
  if (err instanceof TenantContextMissing) return true;
  if (typeof err !== "object" || err === null) return false;
  const { code, hint } = err as { code?: unknown; hint?: unknown };
  if (code === "42501") return true;
  return code === "P0001" && typeof hint === "string" && CONTEXT_HINTS.has(hint);
}

/**
 * True when a job function refused a lease token that no longer holds: another
 * worker took the job over, or it was released (F-20a, ADR-0050). SQLSTATE
 * P0001 with the hint `humanagi:stale-lease`.
 */
export function isStaleLeaseError(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const { code, hint } = err as { code?: unknown; hint?: unknown };
  return code === "P0001" && hint === "humanagi:stale-lease";
}

// The audit write path (F-05, Technical Plan §5 and §9) ----------------------

export { AuditEntryInvalid } from "./audit/entry.js";

/** An audit row could not be appended; `cause` is the database error. The change was rolled back. */
export class AuditWriteFailed extends Error {
  override name = "AuditWriteFailed";
}

/** A tenant transaction wrote or locked a row without queuing an audit entry; it was rolled back. */
export class AuditMissing extends Error {
  override name = "AuditMissing";
}

/** The connection failed while COMMIT ran: the change may or may not have been saved. */
export class CommitOutcomeUnknown extends Error {
  override name = "CommitOutcomeUnknown";
}

/** Handler code tried to end or control the transaction itself (q.query refuses it). */
export class TransactionControlRefused extends Error {
  override name = "TransactionControlRefused";
}

const RETRYABLE_SQLSTATES = new Set(["55P03", "57014", "40001", "40P01", "57P01"]);
const CONNECTION_MESSAGES = [
  "Connection terminated unexpectedly",
  "Client has encountered a connection error and is not queryable",
];
const CONNECTION_CODES = new Set(["ECONNRESET", "EPIPE", "ETIMEDOUT"]);

/** A lost connection, which node-postgres reports without a SQLSTATE (or as class 08). */
export function isConnectionError(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const { code, message } = err as { code?: unknown; message?: unknown };
  if (typeof code === "string" && (code.startsWith("08") || CONNECTION_CODES.has(code))) {
    return true;
  }
  return typeof message === "string" && CONNECTION_MESSAGES.some((m) => message.includes(m));
}

/**
 * True for a failure worth retrying, raised before COMMIT: a lock or statement
 * timeout, a serialization failure or deadlock, an administrator's termination,
 * or a lost connection.
 */
export function isRetryableDbError(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const { code } = err as { code?: unknown };
  if (typeof code === "string" && RETRYABLE_SQLSTATES.has(code)) return true;
  return isConnectionError(err);
}

/** What an error raised by COMMIT itself means: a lost connection leaves the outcome unknown. */
export function commitError(err: unknown): unknown {
  return isConnectionError(err)
    ? new CommitOutcomeUnknown("The connection failed during COMMIT", { cause: err })
    : err;
}
