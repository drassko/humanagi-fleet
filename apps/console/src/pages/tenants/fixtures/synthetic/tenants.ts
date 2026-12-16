// Synthetic test data: not real tenants or people (CLAUDE.md §5.2).
/** Tenants and answers for the Tenants page's component tests (F-39 plan item 38). */
import { personaById } from "@humanagi/shared/access/fixtures";
import type { TenantSummary } from "../../tenants-api";

export const superAdmin = () => {
  const p = personaById("super-admin");
  if (p === undefined) throw new Error("super-admin persona");
  return p.me;
};

const base = {
  emailDomains: ["north.example.test"],
  createdAt: "2026-12-16T09:30:00.000Z",
  awaitingFirstAdmin: false,
};

export const SETTING_UP: TenantSummary = {
  ...base,
  tenantId: "00000000-0000-4000-8000-0000000000a1",
  name: "Alpha Plant",
  alias: "alpha-plant",
  status: "provisioning",
  emailDomains: ["alpha.example.test", "alpha2.example.test"],
  awaitingFirstAdmin: true,
};
export const AWAITING: TenantSummary = {
  ...base,
  tenantId: "00000000-0000-4000-8000-0000000000a2",
  name: "Beta Plant",
  alias: "beta-plant",
  status: "active",
  awaitingFirstAdmin: true,
};
export const ACTIVE: TenantSummary = {
  ...base,
  tenantId: "00000000-0000-4000-8000-0000000000a3",
  name: "Gamma Plant",
  alias: "gamma-plant",
  status: "active",
};
export const SUSPENDED: TenantSummary = {
  ...base,
  tenantId: "00000000-0000-4000-8000-0000000000a4",
  name: "Delta Plant",
  alias: "delta-plant",
  status: "suspended",
};

export const LINK =
  "https://console.example.test/v1/auth/login?intent=tenant&org=new-plant&login_hint=ana%40new.example.test&step_up=1";
export const CODE = "CODEABCDEFGHJKLMNPQR";
export const CREATED = {
  tenantId: "00000000-0000-4000-8000-0000000000a9",
  link: LINK,
  code: CODE,
  invitedUntil: "2026-12-23T10:00:00.000Z",
};
export const INVITED = {
  membershipId: "00000000-0000-4000-8000-0000000000c1",
  link: LINK,
  code: CODE,
  invitedUntil: "2026-12-23T10:00:00.000Z",
};
