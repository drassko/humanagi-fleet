/**
 * Roles, capabilities and the role-to-capability map shared by the console and
 * the API (F-02, Technical Plan §1). Browser-safe: no Node imports.
 *
 * Sources: CLAUDE.md §6 for the tenant roles; RFC decision 7 and backlog F-04
 * for the super admin's platform-only scope (ADR-0031, written in F-04). The
 * vocabulary only grows: a later item adds capabilities as new entries, never
 * renames or removes one (rule 18).
 */

/** Tenant roles, as stored in `app.role_grants.role` (F-03). */
export const TENANT_ROLES = [
  "tenant_admin",
  "site_manager",
  "operator",
  "analyst",
  "viewer",
] as const;
export type TenantRole = (typeof TENANT_ROLES)[number];

/** Platform roles. Not a tenant grant: a grant held in PostgreSQL (`app.platform_grants`), reported by `/v1/me` (ADR-0031). */
export const PLATFORM_ROLES = ["super_admin"] as const;
export type PlatformRole = (typeof PLATFORM_ROLES)[number];

/**
 * Tenant capabilities, named `<area>.<verb>`. `sites.manage` and `users.manage`
 * open the Sites and Users pages; F-31 added one capability per action
 * (F-31 Technical Plan §1). `*_basic` covers only operator, analyst and viewer
 * grants on one named site.
 */
export const CAPABILITIES = [
  "sites.manage",
  "users.manage",
  "sites.create",
  "sites.edit",
  "sites.delete",
  "users.invite",
  "users.grant",
  "users.suspend",
  "users.remove",
  "users.invite_basic",
  "users.grant_basic",
  // Live events and, from F-10, the fleet views (F-09; CLAUDE.md §6: every role views).
  "fleet.view",
  // F-07: register, move, revoke and retire robots; issue enrollment tokens
  // (tenant admins only, so admin-only by derivation and behind step-up).
  "robots.manage",
  "robots.enroll",
  // F-08: send commands to robots (CLAUDE.md §6: dispatch, pause, stop): tenant
  // admins, site managers and operators, at the robot's site.
  "robots.command",
  // F-13: import maps, export point clouds and make a map version current
  // (CLAUDE.md §6: maps are tenant admins' and site managers'), at the site.
  "maps.manage",
  // F-16: request route plans and leg lookups (CLAUDE.md §6: operators and site
  // managers plan), at the site.
  "routes.plan",
  // F-17a: create, edit, publish and delete routes (F17-D9: tenant admins and
  // site managers; operators plan only), at the site.
  "routes.edit",
] as const;
export type Capability = (typeof CAPABILITIES)[number];

/** Platform capabilities, held only through a platform role. */
export const PLATFORM_CAPABILITIES = ["tenants.manage"] as const;
export type PlatformCapability = (typeof PLATFORM_CAPABILITIES)[number];

/**
 * What a role may do at each level. Tenant level: actions on the tenant as a
 * whole (create a site, grant a role on all sites). Site level: actions at a
 * site, wherever the grant applies (one site, or all sites when `siteId` is
 * null). An all-sites grant never adds tenant-level capabilities.
 */
export interface RoleCapabilities {
  readonly tenantLevel: readonly Capability[];
  readonly siteLevel: readonly Capability[];
}

/** What a tenant admin and a site manager both hold at site level (F-31 §1). */
const SITE_LEVEL = [
  "sites.manage",
  "users.manage",
  "sites.edit",
  "users.invite_basic",
  "users.grant_basic",
  "fleet.view",
  "robots.manage",
  "robots.command",
  "maps.manage",
  "routes.plan",
  "routes.edit",
] as const;

/** Operators: view, command robots (F-08) and plan routes (F-16) at their sites. */
const OPERATOR: RoleCapabilities = Object.freeze({
  tenantLevel: Object.freeze([]),
  siteLevel: Object.freeze(["fleet.view", "robots.command", "routes.plan"] as const),
});

/** Analysts and viewers: view only, so far (F-09). */
const VIEW_ONLY: RoleCapabilities = Object.freeze({
  tenantLevel: Object.freeze([]),
  siteLevel: Object.freeze(["fleet.view"] as const),
});

export const ROLE_CAPABILITIES: Readonly<Record<TenantRole, RoleCapabilities>> = Object.freeze({
  tenant_admin: Object.freeze({
    tenantLevel: Object.freeze([
      "sites.manage",
      "users.manage",
      "sites.create",
      "sites.delete",
      "users.invite",
      "users.grant",
      "users.suspend",
      "users.remove",
    ] as const),
    siteLevel: Object.freeze([...SITE_LEVEL, "robots.enroll"] as const),
  }),
  // Own sites only, basic roles only (CLAUDE.md §6, F-31 decision 9).
  site_manager: Object.freeze({
    tenantLevel: Object.freeze([]),
    siteLevel: Object.freeze(SITE_LEVEL),
  }),
  operator: OPERATOR,
  analyst: VIEW_ONLY,
  viewer: VIEW_ONLY,
});

export const PLATFORM_ROLE_CAPABILITIES: Readonly<
  Record<PlatformRole, readonly PlatformCapability[]>
> = Object.freeze({
  super_admin: Object.freeze(["tenants.manage"] as const),
});

export function isTenantRole(value: unknown): value is TenantRole {
  return (TENANT_ROLES as readonly unknown[]).includes(value);
}

export function isPlatformRole(value: unknown): value is PlatformRole {
  return (PLATFORM_ROLES as readonly unknown[]).includes(value);
}

export function isCapability(value: unknown): value is Capability {
  return (CAPABILITIES as readonly unknown[]).includes(value);
}

export function isPlatformCapability(value: unknown): value is PlatformCapability {
  return (PLATFORM_CAPABILITIES as readonly unknown[]).includes(value);
}

/**
 * Capabilities that, at a level, only a `tenant_admin` grant gives (F-04 §3).
 * A route needing one of them must also require a recent second factor; the
 * API's route registry refuses it otherwise. Derived from ROLE_CAPABILITIES,
 * so a role that later gains a capability at that level takes it off the list.
 */
export const ADMIN_ONLY_CAPABILITIES: RoleCapabilities = Object.freeze({
  tenantLevel: adminOnly("tenantLevel"),
  siteLevel: adminOnly("siteLevel"),
});

function adminOnly(level: keyof RoleCapabilities): readonly Capability[] {
  const others = TENANT_ROLES.filter((role) => role !== "tenant_admin").flatMap(
    (role) => ROLE_CAPABILITIES[role][level],
  );
  return Object.freeze(
    ROLE_CAPABILITIES.tenant_admin[level].filter((capability) => !others.includes(capability)),
  );
}
