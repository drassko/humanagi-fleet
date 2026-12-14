// Synthetic test data: not real people or tenants (CLAUDE.md §5.2).
import type { MeResponse } from "@humanagi/shared/access";

export const TENANT_ID = "1d4b8f60-2a7c-4e19-9b3d-6c5e7a8f9b10";
export const PLANT_A = "7e2c4a91-5b3d-4c8e-a6f1-2d9b0c4e6a01";
export const PLANT_B = "7e2c4a91-5b3d-4c8e-a6f1-2d9b0c4e6a02";

export interface Persona {
  id: string;
  label: string;
  me: MeResponse;
}

function person(n: number, name: string): MeResponse["person"] {
  return {
    id: `3f6a9c20-1b4d-4e7f-8a2c-5d0e1f2a3b${String(n).padStart(2, "0")}`,
    name,
    email: `${name.toLowerCase().replace(/ /g, ".")}@example.test`,
  };
}

function tenant(grants: NonNullable<MeResponse["tenant"]>["grants"]): MeResponse["tenant"] {
  return { id: TENANT_ID, name: "Tenant A", alias: "tenant-a", grants };
}

/** The dev personas (F-02, Technical Plan §6). */
export const PERSONAS: readonly Persona[] = [
  {
    id: "super-admin",
    label: "Super admin",
    me: { person: person(1, "Sue Super"), platform: { roles: ["super_admin"] }, tenant: null },
  },
  {
    id: "tenant-admin",
    label: "Tenant admin (all sites)",
    me: {
      person: person(2, "Tara Admin"),
      platform: { roles: [] },
      tenant: tenant([{ role: "tenant_admin", siteId: null }]),
    },
  },
  {
    id: "site-manager",
    label: "Site manager (Plant A)",
    me: {
      person: person(3, "Sam Manager"),
      platform: { roles: [] },
      tenant: tenant([{ role: "site_manager", siteId: PLANT_A }]),
    },
  },
  {
    id: "operator",
    label: "Operator (Plant A)",
    me: {
      person: person(4, "Omar Operator"),
      platform: { roles: [] },
      tenant: tenant([{ role: "operator", siteId: PLANT_A }]),
    },
  },
  {
    id: "analyst",
    label: "Analyst (Plant B)",
    me: {
      person: person(5, "Ana Analyst"),
      platform: { roles: [] },
      tenant: tenant([{ role: "analyst", siteId: PLANT_B }]),
    },
  },
  {
    id: "viewer",
    label: "Viewer (all sites)",
    me: {
      person: person(6, "Vic Viewer"),
      platform: { roles: [] },
      tenant: tenant([{ role: "viewer", siteId: null }]),
    },
  },
  {
    id: "two-grants",
    label: "Site manager (Plant A) and viewer (Plant B)",
    me: {
      person: person(7, "Tess Two"),
      platform: { roles: [] },
      tenant: tenant([
        { role: "site_manager", siteId: PLANT_A },
        { role: "viewer", siteId: PLANT_B },
      ]),
    },
  },
  {
    id: "no-grants",
    label: "Member with no grants",
    me: { person: person(8, "Nora Nogrants"), platform: { roles: [] }, tenant: tenant([]) },
  },
  {
    id: "no-membership",
    label: "No membership",
    me: { person: person(9, "Nat Notenant"), platform: { roles: [] }, tenant: null },
  },
];

export function personaById(id: string): Persona | undefined {
  return PERSONAS.find((persona) => persona.id === id);
}
