/**
 * Grant evaluation shared by the console and the API (F-02, Technical Plan §1).
 * The tenant checks take grants, never the `/v1/me` response, so the API can
 * call them with the grants it reads from the database.
 */
import {
  PLATFORM_ROLE_CAPABILITIES,
  ROLE_CAPABILITIES,
  type Capability,
  type PlatformCapability,
  type PlatformRole,
} from "./capabilities.js";
import type { Grant, MeResponse } from "./me.js";

export interface CapabilitySet {
  /** Actions on the tenant as a whole. */
  tenantLevel: Capability[];
  /** Site-level actions at every site (from grants with `siteId: null`). */
  allSites: Capability[];
  /** Site-level actions at one site, by site id. */
  bySite: Record<string, Capability[]>;
}

function sortedUnique(values: Iterable<Capability>): Capability[] {
  return [...new Set(values)].sort();
}

/**
 * Which capabilities the grants give. An all-sites grant fills `allSites`,
 * never `tenantLevel`. Asked by the console (nav, tests) and the API.
 */
export function capabilitiesOf(grants: readonly Grant[]): CapabilitySet {
  const tenantLevel = new Set<Capability>();
  const allSites = new Set<Capability>();
  const bySite = new Map<string, Set<Capability>>();
  for (const { role, siteId } of grants) {
    const caps = ROLE_CAPABILITIES[role];
    for (const c of caps.tenantLevel) tenantLevel.add(c);
    if (siteId === null) {
      for (const c of caps.siteLevel) allSites.add(c);
    } else {
      const site = bySite.get(siteId) ?? new Set<Capability>();
      for (const c of caps.siteLevel) site.add(c);
      bySite.set(siteId, site);
    }
  }
  const sites: Record<string, Capability[]> = {};
  for (const [siteId, caps] of bySite) {
    if (caps.size > 0) sites[siteId] = sortedUnique(caps);
  }
  return {
    tenantLevel: sortedUnique(tenantLevel),
    allSites: sortedUnique(allSites),
    bySite: sites,
  };
}

/** Held at any level, anywhere? For the console only: show or hide. */
export function canAnywhere(grants: readonly Grant[], c: Capability): boolean {
  const set = capabilitiesOf(grants);
  return (
    set.tenantLevel.includes(c) ||
    set.allSites.includes(c) ||
    Object.values(set.bySite).some((caps) => caps.includes(c))
  );
}

/**
 * Held at tenant level by one of the person's roles? For the API, for actions
 * on the tenant as a whole: create a site, grant a role on all sites.
 */
export function canTenantWide(grants: readonly Grant[], c: Capability): boolean {
  return capabilitiesOf(grants).tenantLevel.includes(c);
}

/**
 * Held at site level at this site, through a grant at the site or an all-sites
 * grant? For the API, for actions at a site.
 */
export function canAtSite(grants: readonly Grant[], c: Capability, siteId: string): boolean {
  const set = capabilitiesOf(grants);
  return set.allSites.includes(c) || (set.bySite[siteId]?.includes(c) ?? false);
}

/** Held through a platform role? Asked by both sides. */
export function platformCan(roles: readonly PlatformRole[], c: PlatformCapability): boolean {
  return roles.some((role) => PLATFORM_ROLE_CAPABILITIES[role].includes(c));
}

export type AccessState = "platform" | "tenant" | "none";

/**
 * For the console: `platform` when the person has a platform role, `tenant`
 * when the session's tenant gives at least one grant the console knows, and
 * `none` otherwise (No access). A platform person sees platform pages only,
 * until F-04 and ADR-0031 decide whether a session may carry both.
 */
export function accessState(me: MeResponse): AccessState {
  if (me.platform.roles.length > 0) return "platform";
  if (me.tenant !== null && me.tenant.grants.length > 0) return "tenant";
  return "none";
}
