import { BASIC_ROLES, TENANT_ROLES, type TenantRole } from "@humanagi/shared/access";

export const ROLE_LABEL: Record<TenantRole, string> = {
  tenant_admin: "Tenant admin",
  site_manager: "Site manager",
  operator: "Operator",
  analyst: "Analyst",
  viewer: "Viewer",
};

export const ALL_ROLE_OPTIONS = TENANT_ROLES.map((r) => ({ value: r, label: ROLE_LABEL[r] }));
export const BASIC_ROLE_OPTIONS = BASIC_ROLES.map((r) => ({ value: r, label: ROLE_LABEL[r] }));

/** "Operator · Plant North", "Viewer · All sites". */
export function grantLabel(
  grant: { role: TenantRole; siteId: string | null },
  siteName: (id: string) => string,
): string {
  return `${ROLE_LABEL[grant.role]} · ${grant.siteId === null ? "All sites" : siteName(grant.siteId)}`;
}
