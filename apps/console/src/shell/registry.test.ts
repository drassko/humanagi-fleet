import { CAPABILITIES, PLATFORM_CAPABILITIES } from "@humanagi/shared/access";
import { Building2 } from "lucide-react";
import { describe, expect, it } from "vitest";
import { previewFeatures } from "../dev/preview-features";
import { productionFeatures } from "../features";
import { PERSONAS, personaById } from "@humanagi/shared/access/fixtures";
import type { FeatureDescriptor } from "./feature";
import {
  childAllowed,
  consoleCan,
  isChunkLoadError,
  landingPath,
  navFor,
  validateFeatures,
} from "./registry";

/** The M1 pages: Sites and Users (production since F-31) and Tenants (since F-39). */
const m1Features = [...productionFeatures, ...previewFeatures];

function me(id: string) {
  const persona = personaById(id);
  if (persona === undefined) throw new Error(`no persona ${id}`);
  return persona.me;
}

const page = () => Promise.resolve({ default: () => null });

describe("navFor with the dev preview features", () => {
  const nav = (id: string) => {
    const { items, groups } = navFor(m1Features, me(id));
    return { ids: items.map((i) => i.id), groups: groups.map((g) => [g.label, g.itemIds]) };
  };

  it("shows a tenant admin Fleet, the live map, Maps, Routes and Sites, then Robots and Users under Admin; no Tenants", () => {
    expect(nav("tenant-admin")).toEqual({
      ids: ["fleet", "live-map", "maps", "routes", "sites", "robots", "users"],
      groups: [["Admin", ["robots", "users"]]],
    });
  });

  it("shows a site manager the same items (site-level capabilities)", () => {
    expect(nav("site-manager").ids).toEqual([
      "fleet",
      "live-map",
      "maps",
      "routes",
      "sites",
      "robots",
      "users",
    ]);
  });

  it("shows the super admin only Tenants", () => {
    expect(nav("super-admin")).toEqual({ ids: ["tenants"], groups: [["Admin", ["tenants"]]] });
  });

  // F-10: every tenant role views the fleet at its sites; F-13: and its maps; F-14a: and the live map;
  // F-17a: and its routes.
  it.each(["operator", "analyst", "viewer"])(
    "shows %s only Fleet, the live map, Maps and Routes, and no Admin heading",
    (id) => {
      expect(nav(id)).toEqual({ ids: ["fleet", "live-map", "maps", "routes"], groups: [] });
    },
  );

  it.each(["no-grants", "no-membership"])("shows %s nothing, and no Admin heading", (id) => {
    expect(nav(id)).toEqual({ ids: [], groups: [] });
  });

  it("orders the main group before Admin, by order within each", () => {
    const admin = m1Features.find((f) => f.id === "robots")!;
    const main = m1Features.find((f) => f.id === "sites")!;
    const features: FeatureDescriptor[] = [
      {
        ...admin,
        id: "b",
        path: "/b",
        nav: { ...admin.nav, order: 2 },
      },
      {
        ...admin,
        id: "a",
        path: "/a",
        nav: { ...admin.nav, order: 1 },
      },
      {
        ...main,
        id: "m",
        path: "/m",
        nav: { ...main.nav, order: 99 },
      },
    ];
    expect(navFor(features, me("tenant-admin")).items.map((i) => i.id)).toEqual(["m", "a", "b"]);
  });
});

describe("landingPath", () => {
  it("is the first usable item's path", () => {
    // F-10: Fleet is the landing page of every fleet.view holder.
    expect(landingPath(m1Features, me("tenant-admin"))).toBe("/fleet");
    expect(landingPath(m1Features, me("operator"))).toBe("/fleet");
    expect(landingPath(m1Features, me("super-admin"))).toBe("/tenants");
  });

  it("is null when nothing is usable, so / shows Start", () => {
    expect(landingPath(m1Features, me("no-grants"))).toBeNull();
    expect(landingPath([], me("tenant-admin"))).toBeNull();
  });
});

describe("consoleCan", () => {
  it("gives a platform person no tenant capability, even with a tenant", () => {
    const superWithTenant = {
      ...me("super-admin"),
      tenant: me("tenant-admin").tenant,
    };
    for (const c of CAPABILITIES) expect(consoleCan(superWithTenant, c)).toBe(false);
    for (const c of PLATFORM_CAPABILITIES) expect(consoleCan(superWithTenant, c)).toBe(true);
  });

  it("matches every persona's role", () => {
    for (const persona of PERSONAS) {
      const tenantCaps = CAPABILITIES.filter((c) => consoleCan(persona.me, c));
      const platformCaps = PLATFORM_CAPABILITIES.filter((c) => consoleCan(persona.me, c));
      // F-31: a site manager holds the site-level actions; a tenant admin holds every action.
      const siteLevel = [
        "sites.manage",
        "users.manage",
        "sites.edit",
        "users.invite_basic",
        "users.grant_basic",
        "fleet.view",
        // F-07: robots at their sites; issuing enrollment tokens is the tenant admin's.
        "robots.manage",
        // F-08: commands to robots at their sites.
        "robots.command",
        // F-13: maps at their sites.
        "maps.manage",
        // F-16: route plans at their sites.
        "routes.plan",
        // F-17a: routes at their sites.
        "routes.edit",
      ];
      const expected: Record<string, [string[], string[]]> = {
        "super-admin": [[], ["tenants.manage"]],
        "tenant-admin": [[...CAPABILITIES], []],
        "site-manager": [siteLevel, []],
        "site-manager-all": [siteLevel, []],
        "two-grants": [siteLevel, []],
        // F-09: every tenant role views its sites.
        // F-08: operators also command robots; F-16: and plan routes.
        operator: [["fleet.view", "robots.command", "routes.plan"], []],
        analyst: [["fleet.view"], []],
        viewer: [["fleet.view"], []],
      };
      expect([tenantCaps, platformCaps], persona.id).toEqual(expected[persona.id] ?? [[], []]);
    }
  });
});

describe("validateFeatures", () => {
  const base: FeatureDescriptor = {
    id: "x",
    path: "/x",
    capability: "sites.manage",
    nav: { label: "X", icon: Building2, group: "main", order: 1 },
    load: page,
  };

  it("accepts the preview features", () => {
    expect(() => validateFeatures(m1Features)).not.toThrow();
  });

  it("rejects a child path outside its feature, or one that repeats a path (F-10)", () => {
    expect(() =>
      validateFeatures([{ ...base, children: [{ path: "/elsewhere/$id", load: page }] }]),
    ).toThrow(/must be under \/x/);
    expect(() =>
      validateFeatures([
        { ...base, children: [{ path: "/x/$id", load: page }] },
        { ...base, id: "y", path: "/x/$id" },
      ]),
    ).toThrow(/Duplicate feature path/);
  });

  it("rejects a duplicate id, a duplicate path and an unknown capability", () => {
    expect(() => validateFeatures([base, { ...base, path: "/y" }])).toThrow(/Duplicate feature id/);
    expect(() => validateFeatures([base, { ...base, id: "y" }])).toThrow(/Duplicate feature path/);
    expect(() =>
      validateFeatures([{ ...base, capability: "robots.fly" as unknown as "sites.manage" }]),
    ).toThrow(/Unknown capability/);
  });
});

describe("isChunkLoadError", () => {
  it("recognises Chromium's, Firefox's and Safari's failed-import errors", () => {
    expect(
      isChunkLoadError(new TypeError("Failed to fetch dynamically imported module: /a.js")),
    ).toBe(true);
    expect(
      isChunkLoadError(new TypeError("error loading dynamically imported module: /a.js")),
    ).toBe(true);
    expect(isChunkLoadError(new TypeError("Importing a module script failed."))).toBe(true);
  });

  it("is false for other errors", () => {
    expect(isChunkLoadError(new Error("boom"))).toBe(false);
    expect(isChunkLoadError("Failed to fetch dynamically imported module")).toBe(false);
  });
});

describe("childAllowed (F-15a plan item 30)", () => {
  const editor = {
    path: "/maps/$siteId/edit",
    load: page,
    capability: "maps.manage" as const,
    atSite: true,
  };

  it("checks a child's own capability at the route's site", () => {
    const manager = me("site-manager");
    const site = manager.tenant?.grants.find((g) => g.siteId !== null)?.siteId ?? "";
    expect(childAllowed(manager, editor, site)).toBe(true);
    expect(childAllowed(manager, editor, "00000000-0000-4000-8000-0000000000ff")).toBe(false);
    expect(childAllowed(manager, editor, undefined)).toBe(false);
    expect(childAllowed(me("viewer"), editor, site)).toBe(false);
  });

  it("lets a child without a capability through, and checks one without atSite anywhere", () => {
    expect(childAllowed(me("viewer"), { path: "/x/$siteId", load: page }, undefined)).toBe(true);
    expect(childAllowed(me("tenant-admin"), { ...editor, atSite: false }, undefined)).toBe(true);
  });
});
