/**
 * Who may grant, revoke, reissue and see what (F-31 Technical Plan §1, the
 * delegation table). Shared by the API, which decides, and the console, which
 * shows or hides. Browser-safe: no Node imports.
 *
 * Tenant admins act through the tenant-level routes, where the route's
 * capability is the whole check. These functions are for the site routes,
 * where a site manager (or an all-sites site manager) acts on one named site
 * and only for basic roles.
 */
import type { TenantRole } from "./capabilities.js";
import { canAtSite } from "./evaluate.js";
import type { Grant } from "./me.js";

/** The roles a site manager may grant: operator, analyst and viewer. */
export const BASIC_ROLES = ["operator", "analyst", "viewer"] as const;
export type BasicRole = (typeof BASIC_ROLES)[number];

export function isBasicRole(role: TenantRole): role is BasicRole {
  return (BASIC_ROLES as readonly string[]).includes(role);
}

/** A grant with its row ID, as the people routes return it. */
export interface StoredGrant extends Grant {
  grantId: string;
}

/** A grant as a site route shows it: all-sites and non-basic grants are read-only. */
export interface VisibleGrant extends StoredGrant {
  readOnly: boolean;
}

/** May the caller grant `role` on `siteId` through the site route? */
export function canGrantAtSite(
  grants: readonly Grant[],
  role: TenantRole,
  siteId: string,
): boolean {
  return isBasicRole(role) && canAtSite(grants, "users.grant_basic", siteId);
}

/** May the caller revoke `grant` through the site route for `siteId`? Never an all-sites grant. */
export function canRevokeAtSite(grants: readonly Grant[], grant: Grant, siteId: string): boolean {
  return (
    grant.siteId === siteId &&
    isBasicRole(grant.role) &&
    canAtSite(grants, "users.grant_basic", siteId)
  );
}

/**
 * May the caller reissue (or invite again) an invitation through a site route?
 * Every pending grant must be a basic grant on a site the caller manages.
 */
export function canReissueAtSite(
  grants: readonly Grant[],
  pendingGrants: readonly Grant[],
): boolean {
  return (
    pendingGrants.length > 0 &&
    pendingGrants.every(
      (g) =>
        g.siteId !== null &&
        isBasicRole(g.role) &&
        canAtSite(grants, "users.invite_basic", g.siteId),
    )
  );
}

/**
 * What a site route shows of one person's grants: their grants on `siteId`
 * (editable when basic) and their all-sites grants (always read-only). Grants
 * on other sites are left out.
 */
export function visibleGrants(
  siteId: string,
  personGrants: readonly StoredGrant[],
): VisibleGrant[] {
  return personGrants
    .filter((g) => g.siteId === siteId || g.siteId === null)
    .map((g) => ({ ...g, readOnly: g.siteId === null || !isBasicRole(g.role) }));
}

/** Nobody invites a person who holds a platform grant (a super admin). */
export function canInvite(isPlatformPerson: boolean): boolean {
  return !isPlatformPerson;
}
