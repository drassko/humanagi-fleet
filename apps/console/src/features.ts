import { Bot, Building2, LayoutGrid, Landmark, Map, Radar, Route, Users } from "lucide-react";
import type { FeatureDescriptor } from "./shell/feature";

/**
 * The features registered in production builds (the registration gate, F-02).
 * F-31 added Sites and Users, moved from src/dev/preview-features.ts with the
 * same ids, paths, capabilities and nav; F-39 moved Tenants the same way.
 * F-10 added Fleet, with the robot dashboard as its child route. F-13 added
 * Maps after Fleet (order 3, leaving 2 for the live map), with each site's maps
 * as its child route. F-14a added the live map at order 2. F-17a added Routes at order 4.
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
  // F-14a: the live map, all robots of one site (`?site=…&robot=…`).
  {
    id: "live-map",
    path: "/live-map",
    capability: "fleet.view",
    nav: { label: "Live map", icon: Radar, group: "main", order: 2 },
    load: () => import("./pages/live-map/LiveMapPage").then((m) => ({ default: m.LiveMapPage })),
  },
  {
    id: "maps",
    path: "/maps",
    capability: "fleet.view",
    nav: { label: "Maps", icon: Map, group: "main", order: 3 },
    load: () => import("./pages/maps/MapsPage").then((m) => ({ default: m.MapsPage })),
    children: [
      {
        path: "/maps/$siteId",
        load: () => import("./pages/maps/MapsPage").then((m) => ({ default: m.MapsPage })),
      },
      // F-15a: the map editor, for maps.manage at the site only (hidden, not disabled).
      {
        path: "/maps/$siteId/edit",
        capability: "maps.manage",
        atSite: true,
        load: () =>
          import("./pages/maps/editor/EditorPage").then((m) => ({ default: m.EditorPage })),
      },
    ],
  },
  // F-17a: routes and the route planner (TP §7), after Maps. Every fleet.view holder reads
  // routes; trying a plan needs routes.plan at the site (hidden, not disabled).
  {
    id: "routes",
    path: "/routes",
    capability: "fleet.view",
    nav: { label: "Routes", icon: Route, group: "main", order: 4 },
    load: () => import("./pages/routes/RoutesPage").then((m) => ({ default: m.RoutesPage })),
    children: [
      {
        path: "/routes/$siteId",
        load: () => import("./pages/routes/RoutesPage").then((m) => ({ default: m.RoutesPage })),
      },
      {
        path: "/routes/$siteId/new",
        capability: "routes.plan",
        atSite: true,
        load: () => import("./pages/routes/PlannerPage").then((m) => ({ default: m.PlannerPage })),
      },
      {
        path: "/routes/$siteId/$routeId",
        load: () => import("./pages/routes/PlannerPage").then((m) => ({ default: m.PlannerPage })),
      },
      {
        path: "/routes/$siteId/$routeId/versions/$n",
        load: () => import("./pages/routes/VersionPage").then((m) => ({ default: m.VersionPage })),
      },
      // F-18a: one dispatched run. Under Routes, not Sites (design §7's /sites/… path), so every
      // fleet.view holder reaches it; Sites needs sites.manage.
      {
        path: "/routes/$siteId/runs/$runId",
        load: () => import("./pages/runs/RunPage").then((m) => ({ default: m.RunPage })),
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
