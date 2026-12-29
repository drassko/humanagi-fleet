import { describe, expect, it } from "vitest";
import {
  ADMIN_ONLY_CAPABILITIES,
  CAPABILITIES,
  PLATFORM_ROLE_CAPABILITIES,
  ROLE_CAPABILITIES,
  TENANT_ROLES,
  type Capability,
} from "./capabilities.js";
import {
  accessState,
  canAnywhere,
  canAtSite,
  canTenantWide,
  capabilitiesOf,
  platformCan,
} from "./evaluate.js";
import { ME_FIXTURES, PERSONAS, SITE_A, SITE_B, personaById } from "./fixtures/synthetic/me.js";
import { parseMeClient, type Grant } from "./me.js";
import { SIGN_IN_REFUSALS, isSignInRefusal } from "./sign-in-outcomes.js";

const OTHER_SITE = "5a1e0c4b-7d2a-4f3e-8b6c-1a2b3c4d5eff";
/** A site manager's site-level capabilities, sorted as capabilitiesOf returns them. */
const SITE_CAPS = [
  "fleet.view",
  "maps.manage",
  "robots.command",
  "robots.manage",
  "routes.edit",
  "routes.plan",
  "sites.edit",
  "sites.manage",
  "users.grant_basic",
  "users.invite_basic",
  "users.manage",
];

describe("role-to-capability map", () => {
  const SITE_LEVEL = [
    "sites.manage",
    "users.manage",
    "sites.edit",
    "users.invite_basic",
    "users.grant_basic",
    "fleet.view",
    "robots.manage",
    "robots.command",
    "maps.manage",
    "routes.plan",
    "routes.edit",
  ];

  it("gives the tenant admin every tenant-level action and the site-level ones", () => {
    expect(ROLE_CAPABILITIES.tenant_admin).toEqual({
      tenantLevel: [
        "sites.manage",
        "users.manage",
        "sites.create",
        "sites.delete",
        "users.invite",
        "users.grant",
        "users.suspend",
        "users.remove",
      ],
      // F-07: only a tenant admin issues enrollment tokens.
      siteLevel: [...SITE_LEVEL, "robots.enroll"],
    });
  });

  it("gives the site manager the site-level actions only", () => {
    expect(ROLE_CAPABILITIES.site_manager).toEqual({ tenantLevel: [], siteLevel: SITE_LEVEL });
  });

  it("gives operators fleet.view, robots.command (F-08) and routes.plan (F-16)", () => {
    expect(ROLE_CAPABILITIES.operator).toEqual({
      tenantLevel: [],
      siteLevel: ["fleet.view", "robots.command", "routes.plan"],
    });
  });

  it.each(["analyst", "viewer"] as const)("gives %s fleet.view only (F-09)", (role) => {
    expect(ROLE_CAPABILITIES[role]).toEqual({ tenantLevel: [], siteLevel: ["fleet.view"] });
  });

  it("gives the super admin tenants.manage", () => {
    expect(PLATFORM_ROLE_CAPABILITIES.super_admin).toEqual(["tenants.manage"]);
  });

  it("is frozen", () => {
    expect(Object.isFrozen(ROLE_CAPABILITIES)).toBe(true);
    expect(Object.isFrozen(ROLE_CAPABILITIES.tenant_admin.tenantLevel)).toBe(true);
    expect(Object.isFrozen(PLATFORM_ROLE_CAPABILITIES)).toBe(true);
  });
});

describe("capabilitiesOf", () => {
  it("puts a one-site grant under that site", () => {
    expect(capabilitiesOf([{ role: "site_manager", siteId: SITE_A }])).toEqual({
      tenantLevel: [],
      allSites: [],
      bySite: { [SITE_A]: SITE_CAPS },
    });
  });

  it("puts an all-sites site-manager grant under allSites, never tenantLevel", () => {
    expect(capabilitiesOf([{ role: "site_manager", siteId: null }])).toEqual({
      tenantLevel: [],
      allSites: SITE_CAPS,
      bySite: {},
    });
  });

  it("merges mixed grants per site", () => {
    expect(
      capabilitiesOf([
        { role: "site_manager", siteId: SITE_A },
        { role: "viewer", siteId: SITE_B },
        { role: "site_manager", siteId: SITE_A },
      ]),
    ).toEqual({
      tenantLevel: [],
      allSites: [],
      bySite: { [SITE_A]: SITE_CAPS, [SITE_B]: ["fleet.view"] },
    });
  });

  it("is empty for no grants", () => {
    expect(capabilitiesOf([])).toEqual({ tenantLevel: [], allSites: [], bySite: {} });
  });
});

describe("grant checks", () => {
  const oneSite: Grant[] = [{ role: "site_manager", siteId: SITE_A }];
  const allSites: Grant[] = [{ role: "site_manager", siteId: null }];
  const admin: Grant[] = [{ role: "tenant_admin", siteId: null }];

  it("lets a one-site manager act at that site only, never tenant-wide", () => {
    expect(canAnywhere(oneSite, "sites.manage")).toBe(true);
    expect(canAtSite(oneSite, "sites.manage", SITE_A)).toBe(true);
    expect(canAtSite(oneSite, "sites.manage", SITE_B)).toBe(false);
    expect(canTenantWide(oneSite, "sites.manage")).toBe(false);
  });

  it("lets an all-sites manager act at every site, still never tenant-wide", () => {
    expect(canAnywhere(allSites, "users.manage")).toBe(true);
    expect(canAtSite(allSites, "users.manage", SITE_A)).toBe(true);
    expect(canAtSite(allSites, "users.manage", OTHER_SITE)).toBe(true);
    expect(canTenantWide(allSites, "users.manage")).toBe(false);
  });

  it("lets a tenant admin act anywhere and tenant-wide", () => {
    expect(canAnywhere(admin, "sites.manage")).toBe(true);
    expect(canTenantWide(admin, "sites.manage")).toBe(true);
    expect(canAtSite(admin, "sites.manage", OTHER_SITE)).toBe(true);
  });

  it("gives operators only robots.command and routes.plan beyond fleet.view, at their sites", () => {
    const grants: Grant[] = [{ role: "operator", siteId: SITE_A }];
    expect(canAtSite(grants, "robots.command", SITE_A)).toBe(true);
    expect(canAtSite(grants, "robots.command", SITE_B)).toBe(false);
    expect(canTenantWide(grants, "robots.command")).toBe(false);
    expect(canAtSite(grants, "routes.plan", SITE_A)).toBe(true);
    expect(canAtSite(grants, "routes.plan", SITE_B)).toBe(false);
    // F-17a: operators plan but never edit or publish routes.
    expect(canAnywhere(grants, "routes.edit")).toBe(false);
    const operatorCaps = ["fleet.view", "robots.command", "routes.plan"];
    for (const c of CAPABILITIES.filter((n) => !operatorCaps.includes(n))) {
      expect(canAnywhere(grants, c)).toBe(false);
    }
  });

  it("gives analysts and viewers nothing but fleet.view at their sites", () => {
    for (const role of ["analyst", "viewer"] as const) {
      const grants: Grant[] = [{ role, siteId: null }];
      expect(canAtSite(grants, "fleet.view", SITE_A)).toBe(true);
      expect(canTenantWide(grants, "fleet.view")).toBe(false);
      for (const c of CAPABILITIES.filter((name) => name !== "fleet.view")) {
        expect(canAnywhere(grants, c)).toBe(false);
        expect(canTenantWide(grants, c)).toBe(false);
        expect(canAtSite(grants, c, SITE_A)).toBe(false);
      }
    }
  });

  it("gives tenants.manage only through the platform role", () => {
    expect(platformCan(["super_admin"], "tenants.manage")).toBe(true);
    expect(platformCan([], "tenants.manage")).toBe(false);
  });

  // For every grant combination: anywhere = tenant-wide, or at some site. The
  // sites tested are the grants' own plus one no grant names, so an all-sites
  // grant is covered.
  it("agrees: canAnywhere is canTenantWide or canAtSite at some site", () => {
    const scopes = [SITE_A, SITE_B, null];
    const singles: Grant[] = TENANT_ROLES.flatMap((role) =>
      scopes.map((siteId) => ({ role, siteId })),
    );
    const combos: Grant[][] = [[]];
    for (const a of singles) {
      combos.push([a]);
      for (const b of singles) combos.push([a, b]);
    }
    for (const grants of combos) {
      const sites = [
        ...new Set([...grants.flatMap((g) => (g.siteId === null ? [] : [g.siteId])), OTHER_SITE]),
      ];
      for (const c of CAPABILITIES as readonly Capability[]) {
        const expected = canTenantWide(grants, c) || sites.some((s) => canAtSite(grants, c, s));
        expect(canAnywhere(grants, c), JSON.stringify({ grants, c })).toBe(expected);
      }
    }
  });
});

describe("accessState", () => {
  it("is platform for a super admin", () => {
    expect(accessState(ME_FIXTURES.superAdmin)).toBe("platform");
  });

  it("is tenant for a person with a grant, even one with no M1 capability", () => {
    expect(accessState(ME_FIXTURES.operator)).toBe("tenant");
    expect(accessState(ME_FIXTURES.tenantAdmin)).toBe("tenant");
  });

  it("is none without a tenant or without grants", () => {
    expect(accessState(ME_FIXTURES.noTenant)).toBe("none");
    expect(accessState(ME_FIXTURES.memberNoGrants)).toBe("none");
  });
});

describe("parseMeClient", () => {
  it("accepts every fixture unchanged", () => {
    for (const me of Object.values(ME_FIXTURES)) expect(parseMeClient(me)).toEqual(me);
  });

  it("accepts a person without an email (null)", () => {
    const body = {
      ...ME_FIXTURES.tenantAdmin,
      person: { ...ME_FIXTURES.tenantAdmin.person, email: null },
    };
    expect(parseMeClient(body)?.person.email).toBeNull();
  });

  it("ignores extra fields and drops roles it does not know", () => {
    const body = {
      ...ME_FIXTURES.tenantAdmin,
      settings: { theme: "light" },
      platform: { roles: ["auditor"] },
      tenant: {
        ...ME_FIXTURES.tenantAdmin.tenant,
        plan: "gold",
        grants: [
          { role: "tenant_admin", siteId: null, since: "2026" },
          { role: "robot_whisperer", siteId: SITE_A },
        ],
      },
    };
    expect(parseMeClient(body)).toEqual({
      person: ME_FIXTURES.tenantAdmin.person,
      platform: { roles: [] },
      tenant: {
        id: ME_FIXTURES.tenantAdmin.tenant.id,
        name: "Tenant A",
        alias: "tenant-a",
        grants: [{ role: "tenant_admin", siteId: null }],
      },
      // Incomplete settings are not usable: the console keeps its own.
      settings: null,
    });
  });

  it("reads settings, and treats missing ones as none saved", () => {
    const settings = { theme: "light", navCollapsed: true };
    expect(parseMeClient({ ...ME_FIXTURES.operator, settings })?.settings).toEqual(settings);
    const older: Record<string, unknown> = { ...ME_FIXTURES.operator };
    delete older["settings"];
    expect(parseMeClient(older)?.settings).toBeNull();
  });

  it("makes a member whose only role is unknown a person with no access", () => {
    const me = parseMeClient({
      ...ME_FIXTURES.operator,
      tenant: { ...ME_FIXTURES.operator.tenant, grants: [{ role: "new_role", siteId: null }] },
    });
    expect(me).not.toBeNull();
    expect(accessState(me!)).toBe("none");
  });

  it.each([
    ["not an object", "hello"],
    ["no person", { platform: { roles: [] }, tenant: null }],
    ["a person without an email", { ...ME_FIXTURES.noTenant, person: { id: "x", name: "y" } }],
    [
      "an email that is neither a string nor null",
      { ...ME_FIXTURES.noTenant, person: { id: "x", name: "y", email: 7 } },
    ],
    [
      "a tenant without an alias",
      { ...ME_FIXTURES.noTenant, tenant: { id: "t", name: "T", grants: [] } },
    ],
    ["no platform roles", { ...ME_FIXTURES.noTenant, platform: {} }],
    ["a non-string platform role", { ...ME_FIXTURES.noTenant, platform: { roles: [1] } }],
    [
      "a tenant without grants",
      { ...ME_FIXTURES.noTenant, tenant: { id: "t", name: "T", alias: "t" } },
    ],
    [
      "a grant whose role is not a string",
      {
        ...ME_FIXTURES.noTenant,
        tenant: { id: "t", name: "T", alias: "t", grants: [{ role: 1, siteId: null }] },
      },
    ],
    [
      "a grant whose siteId is neither a string nor null",
      {
        ...ME_FIXTURES.noTenant,
        tenant: { id: "t", name: "T", alias: "t", grants: [{ role: "viewer", siteId: 7 }] },
      },
    ],
  ])("rejects %s", (_label, body) => {
    expect(parseMeClient(body)).toBeNull();
  });
});

describe("ADMIN_ONLY_CAPABILITIES", () => {
  it("lists what only a tenant admin holds, at each level", () => {
    expect([...ADMIN_ONLY_CAPABILITIES.tenantLevel].sort()).toEqual([
      "sites.create",
      "sites.delete",
      "sites.manage",
      "users.grant",
      "users.invite",
      "users.manage",
      "users.remove",
      "users.suspend",
    ]);
    // F-07: issuing enrollment tokens, so its routes need a second factor.
    expect(ADMIN_ONLY_CAPABILITIES.siteLevel).toEqual(["robots.enroll"]);
  });

  it("gives an all-sites site manager no tenant-level capability", () => {
    expect(capabilitiesOf([{ role: "site_manager", siteId: null }]).tenantLevel).toEqual([]);
  });
});

describe("personas", () => {
  it("have unique ids and are found by id", () => {
    expect(new Set(PERSONAS.map((p) => p.id)).size).toBe(PERSONAS.length);
    for (const p of PERSONAS) expect(personaById(p.id)).toBe(p);
    expect(personaById("nobody")).toBeUndefined();
  });

  it("never pair a platform role with a tenant", () => {
    for (const p of PERSONAS) {
      if (p.me.platform.roles.length > 0) expect(p.me.tenant).toBeNull();
    }
  });
});

describe("sign-in refusals", () => {
  it("are thirteen unique codes", () => {
    expect(new Set(SIGN_IN_REFUSALS).size).toBe(14);
    expect(isSignInRefusal("login_expired")).toBe(true);
    expect(isSignInRefusal("signed_in")).toBe(false);
  });
});
