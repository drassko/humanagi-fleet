import { TenantContextMissing } from "./errors.js";
import { isUuid, type Db, type Query } from "./index.js";

/** The fields of a queued job that the tenant helper reads (pg-boss arrives in F-12). */
export interface TenantJob {
  id: string;
  data: { tenant_id?: string };
}

/**
 * Runs a background job inside a tenant transaction. Every job carries its
 * tenant in its payload; a job without one is refused, never run without a
 * tenant (F-03; F-20 runs every job through this helper).
 */
export async function withJobTenant<T>(
  db: Db,
  job: TenantJob,
  fn: (q: Query) => Promise<T>,
): Promise<T> {
  const tenantId = job.data.tenant_id;
  if (!isUuid(tenantId)) throw new TenantContextMissing("Job has no valid tenant_id");
  // A job acts as the system, never as the person who queued it (F-05, Technical Plan §5).
  return db.tx({ tenantId, requestId: job.id, actor: { kind: "system" } }, fn);
}
