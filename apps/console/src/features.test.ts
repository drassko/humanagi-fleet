import { describe, expect, it } from "vitest";
import { previewFeatures } from "./dev/preview-features";
import { productionFeatures } from "./features";

describe("productionFeatures", () => {
  // F-31 registered Sites and Users (CUJ 6); F-39 moved Tenants; F-10 added Fleet first.
  it("registers Fleet (F-10), the live map (F-14a), Maps (F-13), Routes (F-17a), Sites, Robots (F-07), Users and Tenants, with their ids, paths and capabilities", () => {
    expect(
      productionFeatures.map((f) => ({
        id: f.id,
        path: f.path,
        capability: f.capability,
        nav: f.nav.label,
      })),
    ).toEqual([
      { id: "fleet", path: "/fleet", capability: "fleet.view", nav: "Fleet" },
      { id: "live-map", path: "/live-map", capability: "fleet.view", nav: "Live map" },
      { id: "maps", path: "/maps", capability: "fleet.view", nav: "Maps" },
      { id: "routes", path: "/routes", capability: "fleet.view", nav: "Routes" },
      { id: "sites", path: "/sites", capability: "sites.manage", nav: "Sites" },
      { id: "robots", path: "/robots", capability: "robots.manage", nav: "Robots" },
      { id: "users", path: "/users", capability: "users.manage", nav: "Users and roles" },
      { id: "tenants", path: "/tenants", capability: "tenants.manage", nav: "Tenants" },
    ]);
  });

  it("gives Fleet the robot dashboard as its child route, with no nav item (F-10)", () => {
    const fleet = productionFeatures.find((f) => f.id === "fleet");
    expect(fleet?.children?.map((c) => c.path)).toEqual(["/fleet/$robotId"]);
  });

  it("gives Routes the list, the planner, the version page and the run page, after Maps (F-17a, F-18a)", () => {
    const routes = productionFeatures.find((f) => f.id === "routes");
    expect(routes?.nav).toMatchObject({ label: "Routes", group: "main", order: 4 });
    expect(routes?.children?.map((c) => c.path)).toEqual([
      "/routes/$siteId",
      "/routes/$siteId/new",
      "/routes/$siteId/$routeId",
      "/routes/$siteId/$routeId/versions/$n",
      // F-18a: a dispatched run, for every fleet.view holder.
      "/routes/$siteId/runs/$runId",
    ]);
    // Trying a plan is routes.plan at the route's site (hidden, not disabled).
    expect(routes?.children?.[1]).toMatchObject({ capability: "routes.plan", atSite: true });
  });

  it("gives Maps each site's maps as its child route (F-13)", () => {
    const maps = productionFeatures.find((f) => f.id === "maps");
    expect(maps?.children?.map((c) => c.path)).toEqual(["/maps/$siteId", "/maps/$siteId/edit"]);
    // F-15a: the editor is maps.manage at the route's site.
    expect(maps?.children?.[1]).toMatchObject({ capability: "maps.manage", atSite: true });
  });

  it("puts the live map second in the main group, with the radar icon (F-14a)", () => {
    const live = productionFeatures.find((f) => f.id === "live-map");
    expect(live?.nav).toMatchObject({ group: "main", order: 2 });
    expect(live?.nav.icon.displayName ?? "").toMatch(/Radar/);
  });

  it("leaves no previews", () => {
    expect(previewFeatures).toEqual([]);
  });
});
