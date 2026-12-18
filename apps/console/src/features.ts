import { Bot, Building2, LayoutGrid, Landmark, Users } from "lucide-react";
import type { FeatureDescriptor } from "./shell/feature";

/**
 * The features registered in production builds (the registration gate, F-02).
 * F-31 added Sites and Users, moved from src/dev/preview-features.ts with the
 * same ids, paths, capabilities and nav; F-39 moved Tenants the same way.
 * F-10 added Fleet, with the robot dashboard as its child route.
 */
export const productionFeatures: readonly FeatureDescriptor[] = [
  // F-10: the fleet overview, first in the main group, so it is the landing
  // page of every fleet.view holder; the robot dashboard is its child.
  {
    id: "fleet",
    path: "/fleet",
    capability: "fleet.view",
    nav: { label: "Fleet", icon: LayoutGrid, group: "main", order: 1 },
    load: () => import("./pages/fleet/FleetPage").then((m) => ({ default: m.FleetPage })),
    children: [
      {
        path: "/fleet/$robotId",
        load: () => import("./pages/robot/RobotPage").then((m) => ({ default: m.RobotPage })),
      },
    ],
  },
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
