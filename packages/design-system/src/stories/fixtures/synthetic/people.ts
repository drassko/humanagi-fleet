// Synthetic: invented people, sites and codes for the design system's stories (CLAUDE.md §5.2). Not real data.
export const ONE_TIME_CODE = "ABCD-1234";
export const INVITE_LINK = "https://fleet.example.test/invite/8f3c2a91";
export const REQUEST_ID = "req_01JF7Q2M8K4T9V";

export const SITES = [
  { value: "plant-a", label: "Plant A" },
  { value: "plant-b", label: "Plant B" },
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
  /** "Plant A, Plant B" or "all sites". */
  scope: string;
}

export const PEOPLE: Person[] = [
  {
    id: "p01",
    name: "Ana Petrova",
    email: "ana.petrova@example.test",
    state: "active",
    role: "Site manager",
    scope: "Plant A, Plant B",
  },
  {
    id: "p02",
    name: "Marko Ilić",
    email: "marko.ilic@example.test",
    state: "invited",
    role: "Operator",
    scope: "Plant A",
  },
  {
    id: "p03",
    name: "Jana Novak",
    email: "jana.novak@example.test",
    state: "suspended",
    role: "Analyst",
    scope: "all sites",
  },
  {
    id: "p04",
    name: "Luka Horvat",
    email: "luka.horvat@example.test",
    state: "expired",
    role: "Viewer",
    scope: "Plant B",
  },
  {
    id: "p05",
    name: "Eva Kranjc",
    email: "eva.kranjc@example.test",
    state: "active",
    role: "Tenant admin",
    scope: "all sites",
  },
  {
    id: "p06",
    name: "Petar Jovanović",
    email: "petar.jovanovic@example.test",
    state: "active",
    role: "Operator",
    scope: "Plant B",
  },
  {
    id: "p07",
    name: "Mila Kovač",
    email: "mila.kovac@example.test",
    state: "active",
    role: "Operator",
    scope: "Plant A",
  },
  {
    id: "p08",
    name: "Tomás Rivera",
    email: "tomas.rivera@example.test",
    state: "invited",
    role: "Viewer",
    scope: "Plant A, Plant B",
  },
  {
    id: "p09",
    name: "Sara Lindqvist",
    email: "sara.lindqvist@example.test",
    state: "active",
    role: "Analyst",
    scope: "Plant B",
  },
  {
    id: "p10",
    name: "Nikola Stojanov",
    email: "nikola.stojanov@example.test",
    state: "active",
    role: "Site manager",
    scope: "Plant A",
  },
  {
    id: "p11",
    name: "Irena Bašić",
    email: "irena.basic@example.test",
    state: "suspended",
    role: "Operator",
    scope: "Plant B",
  },
  {
    id: "p12",
    name: "David Mensah",
    email: "david.mensah@example.test",
    state: "active",
    role: "Viewer",
    scope: "all sites",
  },
];
