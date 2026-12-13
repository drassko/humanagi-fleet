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
