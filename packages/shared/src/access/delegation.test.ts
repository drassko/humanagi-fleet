// Synthetic test data (CLAUDE.md §5.2): site and grant IDs are made up.
import { describe, expect, it } from "vitest";
import {
  BASIC_ROLES,
  canGrantAtSite,
  canInvite,
  canReissueAtSite,
  canRevokeAtSite,
  visibleGrants,
  type StoredGrant,
} from "./delegation.js";
import { TENANT_ROLES } from "./capabilities.js";
import type { Grant } from "./me.js";

const SITE_A = "0b3f4c2e-1111-4a5b-8c6d-000000000001";
const SITE_B = "0b3f4c2e-1111-4a5b-8c6d-000000000002";

const admin: Grant[] = [{ role: "tenant_admin", siteId: null }];
const managerA: Grant[] = [{ role: "site_manager", siteId: SITE_A }];
const managerAll: Grant[] = [{ role: "site_manager", siteId: null }];
const viewerA: Grant[] = [{ role: "viewer", siteId: SITE_A }];

describe("delegation table (F-31 §1)", () => {
  it("lets a site manager grant basic roles on their own site only", () => {
    for (const role of BASIC_ROLES) {
      expect(canGrantAtSite(managerA, role, SITE_A)).toBe(true);
      expect(canGrantAtSite(managerA, role, SITE_B)).toBe(false);
    }
    expect(canGrantAtSite(managerA, "site_manager", SITE_A)).toBe(false);
    expect(canGrantAtSite(managerA, "tenant_admin", SITE_A)).toBe(false);
  });

  it("lets an all-sites site manager grant basic roles on every site, nothing more", () => {
    expect(canGrantAtSite(managerAll, "viewer", SITE_A)).toBe(true);
    expect(canGrantAtSite(managerAll, "viewer", SITE_B)).toBe(true);
    expect(canGrantAtSite(managerAll, "site_manager", SITE_B)).toBe(false);
  });

  it("lets the tenant admin use the site routes for basic roles too", () => {
    expect(canGrantAtSite(admin, "operator", SITE_B)).toBe(true);
    expect(canGrantAtSite(admin, "site_manager", SITE_B)).toBe(false);
  });

  it("gives other roles nothing", () => {
    for (const role of TENANT_ROLES) expect(canGrantAtSite(viewerA, role, SITE_A)).toBe(false);
  });

  it("revokes only basic grants on the named site, never all-sites grants", () => {
    expect(canRevokeAtSite(managerA, { role: "analyst", siteId: SITE_A }, SITE_A)).toBe(true);
    expect(canRevokeAtSite(managerA, { role: "analyst", siteId: SITE_B }, SITE_A)).toBe(false);
    expect(canRevokeAtSite(managerA, { role: "analyst", siteId: SITE_B }, SITE_B)).toBe(false);
    expect(canRevokeAtSite(managerA, { role: "site_manager", siteId: SITE_A }, SITE_A)).toBe(false);
    expect(canRevokeAtSite(managerAll, { role: "viewer", siteId: null }, SITE_A)).toBe(false);
    expect(canRevokeAtSite(managerAll, { role: "viewer", siteId: SITE_B }, SITE_B)).toBe(true);
  });

  it("reissues only when every pending grant is basic on a site the caller manages", () => {
    const managerAB: Grant[] = [...managerA, { role: "site_manager", siteId: SITE_B }];
    const both: Grant[] = [
      { role: "viewer", siteId: SITE_A },
      { role: "operator", siteId: SITE_B },
    ];
    expect(canReissueAtSite(managerAB, both)).toBe(true);
    expect(canReissueAtSite(managerA, both)).toBe(false);
    expect(canReissueAtSite(managerA, [{ role: "viewer", siteId: SITE_A }])).toBe(true);
    expect(canReissueAtSite(managerA, [{ role: "site_manager", siteId: SITE_A }])).toBe(false);
    expect(canReissueAtSite(managerAll, [{ role: "viewer", siteId: null }])).toBe(false);
    expect(canReissueAtSite(managerA, [])).toBe(false);
  });

  it("shows grants on the site and all-sites grants, the latter read-only", () => {
    const grants: StoredGrant[] = [
      { grantId: "g1", role: "viewer", siteId: SITE_A },
      { grantId: "g2", role: "operator", siteId: SITE_B },
      { grantId: "g3", role: "analyst", siteId: null },
      { grantId: "g4", role: "site_manager", siteId: SITE_A },
    ];
    expect(visibleGrants(SITE_A, grants)).toEqual([
      { grantId: "g1", role: "viewer", siteId: SITE_A, readOnly: false },
      { grantId: "g3", role: "analyst", siteId: null, readOnly: true },
      { grantId: "g4", role: "site_manager", siteId: SITE_A, readOnly: true },
    ]);
  });

  it("never invites a person holding a platform grant", () => {
    expect(canInvite(true)).toBe(false);
    expect(canInvite(false)).toBe(true);
  });
});
