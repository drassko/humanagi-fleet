/**
 * The strict `GET /v1/me` schema (F-02, Technical Plan §1). Server only: F-04
 * validates the API's answer against it and generates OpenAPI from it. The
 * console never imports this module (lint and the console's build enforce it);
 * it uses the lenient `parseMeClient` from `@humanagi/shared/access`.
 */
import { Type } from "typebox";

const Uuid = Type.String({ format: "uuid" });

// Written out (not mapped from TENANT_ROLES) so TypeBox infers the literal
// union; a test checks they match the lists in capabilities.ts.
export const TenantRoleSchema = Type.Union([
  Type.Literal("tenant_admin"),
  Type.Literal("site_manager"),
  Type.Literal("operator"),
  Type.Literal("analyst"),
  Type.Literal("viewer"),
]);
export const PlatformRoleSchema = Type.Union([Type.Literal("super_admin")]);

export const GrantSchema = Type.Object(
  {
    role: TenantRoleSchema,
    siteId: Type.Union([Uuid, Type.Null()]),
  },
  { additionalProperties: false },
);

/** The person's display settings (F-04 §9): the body of PUT /v1/me/settings. */
export const SettingsSchema = Type.Object(
  {
    theme: Type.Union([Type.Literal("dark"), Type.Literal("light")]),
    navCollapsed: Type.Boolean(),
  },
  { additionalProperties: false },
);

export const MeResponseSchema = Type.Object({
  person: Type.Object(
    {
      id: Uuid,
      // Keycloak's name, or its username when the person has no name (F-04 §9).
      name: Type.String(),
      // Null when the identity provider supplies no email (F-04 §9).
      email: Type.Union([Type.String({ format: "email" }), Type.Null()]),
    },
    { additionalProperties: false },
  ),
  platform: Type.Object({ roles: Type.Array(PlatformRoleSchema) }, { additionalProperties: false }),
  tenant: Type.Union([
    Type.Null(),
    Type.Object(
      {
        id: Uuid,
        name: Type.String(),
        // The organization alias of the session, so the console can sign in
        // again to the same tenant (F-04 §9).
        alias: Type.String(),
        grants: Type.Array(GrantSchema),
      },
      { additionalProperties: false },
    ),
  ]),
  /** Null until the person's first save; the console then uploads its cached values. */
  settings: Type.Union([SettingsSchema, Type.Null()]),
});
