/**
 * Database errors. The core errors live in @humanagi/db (ADR-0044) and are
 * re-exported here; the two below are `api`'s own (F-31).
 */
export {
  AuditEntryInvalid,
  AuditMissing,
  AuditWriteFailed,
  CommitOutcomeUnknown,
  commitError,
  isConnectionError,
  isRetryableDbError,
  isTenantContextError,
  TenantContextMissing,
  TransactionControlRefused,
} from "@humanagi/db";

/**
 * The email-lock pool had no free connection within its timeout (F-31 §4):
 * too many invitations, reissues or removals at once. Mapped to 503 with
 * Retry-After.
 */
export class LockPoolBusy extends Error {
  override name = "LockPoolBusy";
}

/** P0001 with the hint `humanagi:last-admin`: the change would leave no active tenant admin (F-31 §2). */
export function isLastAdminError(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const { code, hint } = err as { code?: unknown; hint?: unknown };
  return code === "P0001" && hint === "humanagi:last-admin";
}
