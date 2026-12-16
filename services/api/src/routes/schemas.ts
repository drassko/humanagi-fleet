/**
 * JSON Schemas of the F-31 and F-39 routes (design: "Route contracts"). OpenAPI is
 * generated from them, so a change here is a contract change (rule 18).
 */
import { Type } from "typebox";

export const Uuid = Type.String({ format: "uuid" });
/**
 * A site ID or null (all sites) in a request body. Null comes first: Fastify's
 * validator coerces types, and would turn null into "" if the string were tried first.
 */
export const SiteIdOrAll = Type.Union([Type.Null(), Uuid]);
export const Timestamp = Type.String({ format: "date-time" });

/** An email address as a person types it; routes lower-case it (F-31, F-39). */
export const Email = Type.String({ minLength: 3, maxLength: 254, pattern: "^[^\\s@]+@[^\\s@]+$" });
/** A first or last name (F-31, F-39). */
export const PersonName = Type.String({ minLength: 1, maxLength: 100 });

export const TenantRoleSchema = Type.Union([
  Type.Literal("tenant_admin"),
  Type.Literal("site_manager"),
  Type.Literal("operator"),
  Type.Literal("analyst"),
  Type.Literal("viewer"),
]);
export const BasicRoleSchema = Type.Union([
  Type.Literal("operator"),
  Type.Literal("analyst"),
  Type.Literal("viewer"),
]);

/** `cursor` and `limit` (1–1,000, default 100) on every list. */
export const PageQuery = Type.Object(
  {
    cursor: Type.Optional(Type.String({ minLength: 1, maxLength: 1024 })),
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 1000, default: 100 })),
  },
  { additionalProperties: false },
);
export const DEFAULT_LIMIT = 100;

export const SiteParams = Type.Object({ siteId: Uuid }, { additionalProperties: false });

export const SiteSchema = Type.Object(
  {
    id: Uuid,
    name: Type.String(),
    timezone: Type.String(),
    address: Type.Union([Type.String(), Type.Null()]),
    updatedAt: Timestamp,
  },
  { additionalProperties: false },
);

export const SiteListSchema = Type.Object(
  { items: Type.Array(SiteSchema), nextCursor: Type.Union([Type.String(), Type.Null()]) },
  { additionalProperties: false },
);

const SiteName = Type.String({ minLength: 1, maxLength: 200 });
const Timezone = Type.String({ minLength: 1, maxLength: 64 });
const Address = Type.String({ maxLength: 500 });

export const CreateSiteBody = Type.Object(
  { name: SiteName, timezone: Timezone, address: Type.Optional(Address) },
  { additionalProperties: false },
);

export const UpdateSiteBody = Type.Object(
  {
    name: Type.Optional(SiteName),
    timezone: Type.Optional(Timezone),
    // Null first: Fastify's validator coerces types, and would turn null into ""
    // when the string branch is tried first.
    address: Type.Optional(Type.Union([Type.Null(), Address])),
  },
  { additionalProperties: false, minProperties: 1 },
);

export const GrantSchema = Type.Object(
  {
    grantId: Uuid,
    role: TenantRoleSchema,
    siteId: Type.Union([Uuid, Type.Null()]),
    readOnly: Type.Boolean(),
  },
  { additionalProperties: false },
);

export const PersonSchema = Type.Object(
  {
    membershipId: Uuid,
    personId: Uuid,
    name: Type.String(),
    email: Type.Union([Type.String(), Type.Null()]),
    status: Type.Union([
      Type.Literal("active"),
      Type.Literal("invited"),
      Type.Literal("suspended"),
    ]),
    invitedUntil: Type.Union([Timestamp, Type.Null()]),
    invitedBy: Type.Union([
      Type.Object(
        { personId: Uuid, name: Type.Union([Type.String(), Type.Null()]) },
        { additionalProperties: false },
      ),
      Type.Null(),
    ]),
    joinedWithCode: Type.Boolean(),
    grants: Type.Array(GrantSchema),
  },
  { additionalProperties: false },
);

export const PersonListSchema = Type.Object(
  { items: Type.Array(PersonSchema), nextCursor: Type.Union([Type.String(), Type.Null()]) },
  { additionalProperties: false },
);

export const NoContent = { description: "Done", type: "null" } as const;
