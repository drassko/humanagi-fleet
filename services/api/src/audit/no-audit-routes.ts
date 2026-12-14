/**
 * State-changing routes allowed to declare `audit: "none"` (F-05, Technical
 * Plan §5). Each entry needs a reason a reviewer accepts. `"none"` is for routes
 * that write nothing to tenant tables: a route that writes must audit, and the
 * commit check in db.tx refuses it otherwise. Empty in F-05.
 */
export interface NoAuditRoute {
  method: string;
  url: string;
  reason: string;
}

export const NO_AUDIT_ROUTES: readonly NoAuditRoute[] = [];
