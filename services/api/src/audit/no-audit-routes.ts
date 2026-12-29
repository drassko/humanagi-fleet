/**
 * State-changing routes allowed to declare `audit: "none"` (F-05, Technical
 * Plan §5). Each entry needs a reason a reviewer accepts. `"none"` is for routes
 * that write nothing to tenant tables, or (F-15a) only a working copy whose
 * transaction names its exemption: a route that writes otherwise must audit,
 * and the commit check in db.tx refuses it.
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
  // F-15a (design §14): the map draft's working copy. The publish records what changed.
  {
    method: "PUT",
    url: "/v1/sites/:siteId/maps/:mapId/draft",
    reason:
      "an autosave of a map draft's working copy, every 2 s; the published version records what changed (F-15a §3, §14)",
  },
  {
    method: "POST",
    url: "/v1/sites/:siteId/maps/:mapId/draft/lease",
    reason: "renews the editor's hold on a map draft every 30 s (F-15a §3)",
  },
  // F-17a (TP §4, §6): the route draft's working copy and its lease. The published version
  // records what changed.
  {
    method: "PUT",
    url: "/v1/sites/:siteId/routes/:routeId/draft",
    reason:
      "an autosave of a route draft's working copy, every 2 s; the published version records what changed (F-17a TP §4)",
  },
  {
    method: "POST",
    url: "/v1/sites/:siteId/routes/:routeId/draft/lease",
    reason: "renews the planner's hold on a route draft every 30 s (F-17a TP §4)",
  },
  {
    method: "POST",
    url: "/v1/sites/:siteId/maps/:mapId/draft/ids",
    reason:
      "moves the map's node-id counter for ids the draft may use; the published version records the ids (F-15a §3, F15a-D6)",
  },
  {
    method: "POST",
    url: "/v1/sites/:siteId/map-versions/:number/make-current",
    reason:
      "replaced by rollback (F-15a §11, F15a-R7): answers 409 map-make-current-replaced and writes nothing",
  },
  // F-16 (TP §11): a route plan request. F-17's route-version publish is audited.
  {
    method: "POST",
    url: "/v1/sites/:siteId/route-plans",
    reason:
      "a plan is a short-lived proposal, neither a command nor a configuration change; publishing it as a route version (F-17) is audited (F-16 §11)",
  },
];
