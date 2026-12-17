import { describe, expect, it } from "vitest";
import { previewFeatures } from "./dev/preview-features";
import { productionFeatures } from "./features";

describe("productionFeatures", () => {
  // F-31 registered Sites and Users (CUJ 6); F-39 moved Tenants.
  it("registers Sites, Robots (F-07), Users and Tenants, with their ids, paths and capabilities", () => {
    expect(
      productionFeatures.map((f) => ({
        id: f.id,
        path: f.path,
        capability: f.capability,
        nav: f.nav.label,
      })),
    ).toEqual([
      { id: "sites", path: "/sites", capability: "sites.manage", nav: "Sites" },
      { id: "robots", path: "/robots", capability: "robots.manage", nav: "Robots" },
      { id: "users", path: "/users", capability: "users.manage", nav: "Users and roles" },
      { id: "tenants", path: "/tenants", capability: "tenants.manage", nav: "Tenants" },
    ]);
  });

  it("leaves no previews", () => {
    expect(previewFeatures).toEqual([]);
  });
});
