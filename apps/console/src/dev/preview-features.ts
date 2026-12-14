import { Building2, Landmark, Users } from "lucide-react";
import type { FeatureDescriptor } from "../shell/feature";

/**
 * Preview entries for the M1 pages, in dev builds only (F-02, Technical
 * Plan §6). F-31 (Sites, Users) and F-39 (Tenants) move each into
 * productionFeatures with a real page, keeping its id, path, capability and nav.
 */
export const previewFeatures: readonly FeatureDescriptor[] = [
  {
    id: "sites",
    path: "/sites",
    capability: "sites.manage",
    nav: { label: "Sites", icon: Building2, group: "main", order: 10 },
    load: () => import("./preview-pages").then((m) => ({ default: m.SitesPreview })),
  },
  {
    id: "users",
    path: "/users",
    capability: "users.manage",
    nav: { label: "Users and roles", icon: Users, group: "admin", order: 10 },
    load: () => import("./preview-pages").then((m) => ({ default: m.UsersPreview })),
  },
  {
    id: "tenants",
    path: "/tenants",
    capability: "tenants.manage",
    nav: { label: "Tenants", icon: Landmark, group: "admin", order: 20 },
    load: () => import("./preview-pages").then((m) => ({ default: m.TenantsPreview })),
  },
];
