import type { Static } from "typebox";
import { Value } from "typebox/value";
import { describe, expect, expectTypeOf, it } from "vitest";
import { ME_FIXTURES, SITE_A } from "../access/fixtures/synthetic/me.js";
import { parseMeClient, type MeResponse } from "../access/me.js";
import { PLATFORM_ROLES, TENANT_ROLES } from "../access/capabilities.js";
import { MeResponseSchema, PlatformRoleSchema, TenantRoleSchema } from "./me-schema.js";

describe("MeResponseSchema", () => {
  it("describes the same type as the hand-written MeResponse", () => {
    expectTypeOf<Static<typeof MeResponseSchema>>().toEqualTypeOf<MeResponse>();
  });

  it("lists exactly the roles in capabilities.ts", () => {
    expect(TenantRoleSchema.anyOf.map((s) => s.const)).toEqual([...TENANT_ROLES]);
    expect(PlatformRoleSchema.anyOf.map((s) => s.const)).toEqual([...PLATFORM_ROLES]);
  });

  it("accepts every fixture, and parseMeClient returns each unchanged", () => {
    for (const me of Object.values(ME_FIXTURES)) {
      expect(Value.Check(MeResponseSchema, me), JSON.stringify(me)).toBe(true);
      expect(parseMeClient(me)).toEqual(me);
    }
  });

  it("accepts a null email and requires the tenant alias", () => {
    expect(
      Value.Check(MeResponseSchema, {
        ...ME_FIXTURES.tenantAdmin,
        person: { ...ME_FIXTURES.tenantAdmin.person, email: null },
      }),
    ).toBe(true);
    const withoutAlias: Record<string, unknown> = { ...ME_FIXTURES.tenantAdmin.tenant };
    delete withoutAlias["alias"];
    expect(
      Value.Check(MeResponseSchema, { ...ME_FIXTURES.tenantAdmin, tenant: withoutAlias }),
    ).toBe(false);
  });

  it("requires settings to be complete or null", () => {
    const body = (settings: unknown) => ({ ...ME_FIXTURES.operator, settings });
    expect(Value.Check(MeResponseSchema, body({ theme: "light", navCollapsed: true }))).toBe(true);
    expect(Value.Check(MeResponseSchema, body(null))).toBe(true);
    expect(Value.Check(MeResponseSchema, body({ theme: "light" }))).toBe(false);
    expect(Value.Check(MeResponseSchema, body({ theme: "blue", navCollapsed: true }))).toBe(false);
  });

  it("rejects an extra nested field", () => {
    const body = {
      ...ME_FIXTURES.tenantAdmin,
      tenant: { ...ME_FIXTURES.tenantAdmin.tenant, plan: "gold" },
    };
    expect(Value.Check(MeResponseSchema, body)).toBe(false);
  });

  it("rejects an unknown role", () => {
    const body = {
      ...ME_FIXTURES.operator,
      tenant: { ...ME_FIXTURES.operator.tenant, grants: [{ role: "auditor", siteId: SITE_A }] },
    };
    expect(Value.Check(MeResponseSchema, body)).toBe(false);
    expect(
      Value.Check(MeResponseSchema, { ...ME_FIXTURES.noTenant, platform: { roles: ["root"] } }),
    ).toBe(false);
  });

  it("rejects an id that is not a UUID and an email that is not one", () => {
    expect(
      Value.Check(MeResponseSchema, {
        ...ME_FIXTURES.noTenant,
        person: { id: "x", name: "N", email: "n@example.test" },
      }),
    ).toBe(false);
    expect(
      Value.Check(MeResponseSchema, {
        ...ME_FIXTURES.noTenant,
        person: { ...ME_FIXTURES.tenantAdmin.person, email: "not-an-email" },
      }),
    ).toBe(false);
  });
});
