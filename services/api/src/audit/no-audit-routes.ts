/**
 * State-changing routes allowed to declare `audit: "none"` (F-05, Technical
 * Plan §5). Each entry needs a reason a reviewer accepts. `"none"` is for routes
 * that write nothing to tenant tables: a route that writes must audit, and the
 * commit check in db.tx refuses it otherwise.
 */
export interface NoAuditRoute {
  method: string;
  url: string;
  reason: string;
}

export const NO_AUDIT_ROUTES: readonly NoAuditRoute[] = [
  {
    method: "POST",
    url: "/v1/auth/callback",
    reason:
      "creates a session and refreshes the person; Keycloak records the sign-in (F-04 §2); an accepted invitation writes users.membership.activated in its own transaction (F-31 §7)",
  },
  {
    method: "POST",
    url: "/v1/auth/logout",
    reason: "ends a session; Keycloak records the sign-out (F-04 §2)",
  },
  {
    method: "PUT",
    url: "/v1/me/settings",
    reason: "a display preference (theme, nav), not a configuration change under rule 16 (F-04 §9)",
  },
  {
    method: "POST",
    url: "/v1/platform/tenants",
    reason:
      "The provisioning broker writes the platform and tenant rows in its own transactions (F-39).",
  },
  {
    method: "POST",
    url: "/v1/platform/tenants/:tenantId/admins",
    reason:
      "The provisioning broker writes the platform and tenant rows in its own transactions (F-39).",
  },
];
