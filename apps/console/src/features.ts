import { Bot, Building2, Landmark, Users } from "lucide-react";
import type { FeatureDescriptor } from "./shell/feature";

/**
 * The features registered in production builds (the registration gate, F-02).
 * F-31 added Sites and Users, moved from src/dev/preview-features.ts with the
 * same ids, paths, capabilities and nav; F-39 moved Tenants the same way.
 */
export const productionFeatures: readonly FeatureDescriptor[] = [
  {
    id: "sites",
    path: "/sites",
    capability: "sites.manage",
    nav: { label: "Sites", icon: Building2, group: "main", order: 10 },
    load: () => import("./pages/sites/SitesPage").then((m) => ({ default: m.SitesPage })),
  },
  // F-07: robots, one site at a time; tenant admins and site managers.
  {
    id: "robots",
    path: "/robots",
    capability: "robots.manage",
    nav: { label: "Robots", icon: Bot, group: "admin", order: 5 },
    load: () => import("./pages/robots/RobotsPage").then((m) => ({ default: m.RobotsPage })),
  },
  {
    id: "users",
    path: "/users",
    capability: "users.manage",
    nav: { label: "Users and roles", icon: Users, group: "admin", order: 10 },
    load: () => import("./pages/users/UsersPage").then((m) => ({ default: m.UsersPage })),
  },
  {
    id: "tenants",
    path: "/tenants",
    capability: "tenants.manage",
    nav: { label: "Tenants", icon: Landmark, group: "admin", order: 20 },
    load: () => import("./pages/tenants/TenantsPage").then((m) => ({ default: m.TenantsPage })),
  },
];
