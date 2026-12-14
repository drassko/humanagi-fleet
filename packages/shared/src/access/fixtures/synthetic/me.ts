// Synthetic test data: not real people or tenants (CLAUDE.md §5.2).
import type { MeResponse } from "../../me.js";

export const TENANT_ID = "0b6f2a0e-1c1d-4c55-9a39-5b0c1d2e3f40";
export const SITE_A = "5a1e0c4b-7d2a-4f3e-8b6c-1a2b3c4d5e01";
export const SITE_B = "5a1e0c4b-7d2a-4f3e-8b6c-1a2b3c4d5e02";

const tenant = (grants: NonNullable<MeResponse["tenant"]>["grants"]) => ({
  id: TENANT_ID,
  name: "Tenant A",
  grants,
});

const person = (n: number, name: string) => ({
  id: `9c2d3e4f-0000-4000-8000-0000000000${String(n).padStart(2, "0")}`,
  name,
  email: `${name.toLowerCase().replace(/ /g, ".")}@example.test`,
});

export const ME_FIXTURES = {
  tenantAdmin: {
    person: person(1, "Tara Admin"),
    platform: { roles: [] },
    tenant: tenant([{ role: "tenant_admin", siteId: null }]),
  },
  siteManagerOneSite: {
    person: person(2, "Sam Manager"),
    platform: { roles: [] },
    tenant: tenant([{ role: "site_manager", siteId: SITE_A }]),
  },
  siteManagerAllSites: {
    person: person(3, "Sasha Manager"),
    platform: { roles: [] },
    tenant: tenant([{ role: "site_manager", siteId: null }]),
  },
  operator: {
    person: person(4, "Omar Operator"),
    platform: { roles: [] },
    tenant: tenant([{ role: "operator", siteId: SITE_A }]),
  },
  analyst: {
    person: person(5, "Ana Analyst"),
    platform: { roles: [] },
    tenant: tenant([{ role: "analyst", siteId: SITE_B }]),
  },
  viewer: {
    person: person(6, "Vic Viewer"),
    platform: { roles: [] },
    tenant: tenant([{ role: "viewer", siteId: null }]),
  },
  twoGrants: {
    person: person(7, "Tess Two"),
    platform: { roles: [] },
    tenant: tenant([
      { role: "site_manager", siteId: SITE_A },
      { role: "viewer", siteId: SITE_B },
    ]),
  },
  memberNoGrants: {
    person: person(8, "Nora Nogrants"),
    platform: { roles: [] },
    tenant: tenant([]),
  },
  noTenant: {
    person: person(9, "Nat Notenant"),
    platform: { roles: [] },
    tenant: null,
  },
  superAdmin: {
    person: person(10, "Sue Super"),
    platform: { roles: ["super_admin"] },
    tenant: null,
  },
  superAdminWithTenant: {
    person: person(11, "Sid Super"),
    platform: { roles: ["super_admin"] },
    tenant: tenant([{ role: "tenant_admin", siteId: null }]),
  },
} satisfies Record<string, MeResponse>;
