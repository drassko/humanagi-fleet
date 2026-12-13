// Synthetic: invented people, sites and codes for the design system's stories (CLAUDE.md §5.2). Not real data.
export const ONE_TIME_CODE = "ABCD-1234";
export const INVITE_LINK = "https://fleet.example.test/invite/8f3c2a91";
export const REQUEST_ID = "req_01JF7Q2M8K4T9V";

export const SITES = [
  { value: "plant-a", label: "Plant A" },
  { value: "plant-b", label: "Plant B" },
  { value: "warehouse-north", label: "Warehouse North" },
  { value: "head-office", label: "Head office" },
];

export const ROLES = [
  { value: "tenant_admin", label: "Tenant admin", description: "Users, sites and integrations" },
  { value: "site_manager", label: "Site manager", description: "Maps, routes and thresholds" },
  { value: "operator", label: "Operator", description: "Dispatch and alarms" },
  { value: "analyst", label: "Analyst", description: "Alarms and thresholds" },
  { value: "viewer", label: "Viewer", description: "Read only" },
];

export interface Person {
  id: string;
  name: string;
  email: string;
  state: "invited" | "active" | "suspended" | "expired";
  role: string;
  scope: string;
}

export const PEOPLE: Person[] = [
  {
    id: "p1",
    name: "Ana Petrova",
    email: "ana.petrova@example.test",
    state: "active",
    role: "Site manager",
    scope: "Plant A, Plant B",
  },
  {
    id: "p2",
    name: "Marko Ilić",
    email: "marko.ilic@example.test",
    state: "invited",
    role: "Operator",
    scope: "Plant A",
  },
  {
    id: "p3",
    name: "Jana Novak",
    email: "jana.novak@example.test",
    state: "suspended",
    role: "Analyst",
    scope: "all sites",
  },
  {
    id: "p4",
    name: "Luka Horvat",
    email: "luka.horvat@example.test",
    state: "expired",
    role: "Viewer",
    scope: "Warehouse North",
  },
  {
    id: "p5",
    name: "Eva Kranjc",
    email: "eva.kranjc@example.test",
    state: "active",
    role: "Tenant admin",
    scope: "all sites",
  },
];
