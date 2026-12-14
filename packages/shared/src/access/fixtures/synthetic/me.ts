// Synthetic test data: not real people or tenants (CLAUDE.md §5.2).
/**
 * The single set of `/v1/me` personas (F-04 item 26), used by the shared
 * tests, the console's tests and its end-to-end stubs. Exported at
 * `@humanagi/shared/access/fixtures`. A super admin never has a tenant in the
 * same answer (F-04 §9), so there is no such fixture.
 */
import type { MeResponse } from "../../me.js";

export const TENANT_ID = "0b6f2a0e-1c1d-4c55-9a39-5b0c1d2e3f40";
export const TENANT_ALIAS = "tenant-a";
export const SITE_A = "5a1e0c4b-7d2a-4f3e-8b6c-1a2b3c4d5e01";
export const SITE_B = "5a1e0c4b-7d2a-4f3e-8b6c-1a2b3c4d5e02";

const tenant = (grants: NonNullable<MeResponse["tenant"]>["grants"]) => ({
  id: TENANT_ID,
  name: "Tenant A",
  alias: TENANT_ALIAS,
  grants,
});

const person = (n: number, name: string) => ({
  id: `9c2d3e4f-0000-4000-8000-0000000000${String(n).padStart(2, "0")}`,
  name,
  email: `${name.toLowerCase().replace(/ /g, ".")}@example.test`,
});

export const ME_FIXTURES = {
  superAdmin: {
    person: person(10, "Sue Super"),
    platform: { roles: ["super_admin"] },
    tenant: null,
    settings: null,
  },
  tenantAdmin: {
    person: person(1, "Tara Admin"),
    platform: { roles: [] },
    tenant: tenant([{ role: "tenant_admin", siteId: null }]),
    settings: null,
  },
  siteManagerOneSite: {
    person: person(2, "Sam Manager"),
    platform: { roles: [] },
    tenant: tenant([{ role: "site_manager", siteId: SITE_A }]),
    settings: null,
  },
  siteManagerAllSites: {
    person: person(3, "Sasha Manager"),
    platform: { roles: [] },
    tenant: tenant([{ role: "site_manager", siteId: null }]),
    settings: null,
  },
  operator: {
    person: person(4, "Omar Operator"),
    platform: { roles: [] },
    tenant: tenant([{ role: "operator", siteId: SITE_A }]),
    settings: null,
  },
  analyst: {
    person: person(5, "Ana Analyst"),
    platform: { roles: [] },
    tenant: tenant([{ role: "analyst", siteId: SITE_B }]),
    settings: null,
  },
  viewer: {
    person: person(6, "Vic Viewer"),
    platform: { roles: [] },
    tenant: tenant([{ role: "viewer", siteId: null }]),
    settings: null,
  },
  twoGrants: {
    person: person(7, "Tess Two"),
    platform: { roles: [] },
    tenant: tenant([
      { role: "site_manager", siteId: SITE_A },
      { role: "viewer", siteId: SITE_B },
    ]),
    // Saved on the server (F-04 §9): the one persona whose settings are not null.
    settings: { theme: "light", navCollapsed: false },
  },
  memberNoGrants: {
    person: person(8, "Nora Nogrants"),
    platform: { roles: [] },
    tenant: tenant([]),
    settings: null,
  },
  noTenant: {
    person: { ...person(9, "Nat Notenant"), email: null },
    platform: { roles: [] },
    tenant: null,
    settings: null,
  },
} satisfies Record<string, MeResponse>;

export interface Persona {
  id: string;
  label: string;
  me: MeResponse;
}

/** The personas in the console's shape: a stable id, a label, the answer. */
export const PERSONAS: readonly Persona[] = Object.freeze([
  { id: "super-admin", label: "Super admin", me: ME_FIXTURES.superAdmin },
  { id: "tenant-admin", label: "Tenant admin (all sites)", me: ME_FIXTURES.tenantAdmin },
  { id: "site-manager", label: "Site manager (Site A)", me: ME_FIXTURES.siteManagerOneSite },
  {
    id: "site-manager-all",
    label: "Site manager (all sites)",
    me: ME_FIXTURES.siteManagerAllSites,
  },
  { id: "operator", label: "Operator (Site A)", me: ME_FIXTURES.operator },
  { id: "analyst", label: "Analyst (Site B)", me: ME_FIXTURES.analyst },
  { id: "viewer", label: "Viewer (all sites)", me: ME_FIXTURES.viewer },
  {
    id: "two-grants",
    label: "Site manager (Site A) and viewer (Site B)",
    me: ME_FIXTURES.twoGrants,
  },
  { id: "no-grants", label: "Member with no grants", me: ME_FIXTURES.memberNoGrants },
  { id: "no-membership", label: "No tenant", me: ME_FIXTURES.noTenant },
]);

export function personaById(id: string): Persona | undefined {
  return PERSONAS.find((persona) => persona.id === id);
}
