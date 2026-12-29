/**
 * JSON Schemas of the F-17a route endpoints (TP §6; plan item 9). The version,
 * validity and draft document shapes come from `@humanagi/shared/routes`, the
 * contract's source; OpenAPI is generated from these, so a change here is a
 * contract change (rule 18).
 */
import {
  ROUTE_FINDING_RULES,
  routeDraftSchema,
  routeValiditySchema,
  routeVersionSchema,
  type RouteDraftDocument,
  type RouteFindingRule,
  type RouteValidity,
} from "@humanagi/shared/routes";
import { Type } from "typebox";
import type { VersionView } from "../db/routes.js";
import { Timestamp, Uuid } from "./schemas.js";

/** A copy without `$id`s, so the same shared schema can sit in several responses. */
function withoutIds<T>(schema: T): T {
  return JSON.parse(JSON.stringify(schema, (k, v: unknown) => (k === "$id" ? undefined : v))) as T;
}

const NullableString = Type.Union([Type.Null(), Type.String()]);
const Fencing = Type.Integer({ minimum: 0, maximum: 2_147_483_647 });
const Revision = Type.Integer({ minimum: 1, maximum: 2_147_483_647 });
const Holder = Type.Union([
  Type.Null(),
  Type.Object({ personId: Uuid, name: NullableString }, { additionalProperties: false }),
]);

export const RouteParams = Type.Object(
  { siteId: Uuid, routeId: Uuid },
  { additionalProperties: false },
);
export const VersionParams = Type.Object(
  { siteId: Uuid, routeId: Uuid, number: Type.Integer({ minimum: 1, maximum: 2_147_483_647 }) },
  { additionalProperties: false },
);
export const ValidityQuery = Type.Object(
  { mapVersion: Type.Integer({ minimum: 1, maximum: 2_147_483_647 }) },
  { additionalProperties: false },
);

export const NameBody = Type.Object(
  { name: Type.String({ minLength: 1, maxLength: 80, pattern: "\\S" }) },
  { additionalProperties: false },
);

export const ValiditySchema = Type.Unsafe<RouteValidity>(withoutIds(routeValiditySchema));
export const VersionSchema = Type.Unsafe<VersionView>(withoutIds(routeVersionSchema));
/** The draft document; validated in full by the handler (`validateRouteDraft`). */
export const RouteDocumentSchema = Type.Unsafe<RouteDraftDocument>({
  ...withoutIds(routeDraftSchema),
  additionalProperties: true,
});

const VersionSummary = Type.Object(
  {
    id: Uuid,
    routeId: Uuid,
    number: Type.Integer(),
    mapVersion: Type.Integer(),
    engineVersion: Type.Integer(),
    robotModel: Type.String(),
    startNode: Type.Integer(),
    endNode: Type.Integer(),
    lengthM: Type.Number(),
    timeS: Type.Number(),
    planId: NullableString,
    note: NullableString,
    publishedBy: Type.Object(
      { personId: Uuid, name: NullableString },
      { additionalProperties: false },
    ),
    publishedAt: Timestamp,
  },
  { additionalProperties: false },
);

export const RouteCreatedSchema = Type.Object(
  { id: Uuid, name: Type.String() },
  { additionalProperties: false },
);

export const RouteListSchema = Type.Object(
  {
    items: Type.Array(
      Type.Object(
        {
          id: Uuid,
          name: Type.String(),
          latestVersion: Type.Union([Type.Null(), VersionSchema]),
          validity: Type.Union([Type.Null(), ValiditySchema]),
          holder: Holder,
          createdAt: Timestamp,
        },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
);

export const RouteSchema = Type.Object(
  {
    id: Uuid,
    siteId: Uuid,
    name: Type.String(),
    latestVersion: Type.Union([Type.Null(), Type.Integer()]),
    versions: Type.Array(VersionSummary),
  },
  { additionalProperties: false },
);

export const RouteDraftSchema = Type.Object(
  {
    routeId: Uuid,
    revision: Type.Integer(),
    state: Type.Union([Type.Literal("editing"), Type.Literal("closed")]),
    holder: Holder,
    leaseExpiresAt: Type.Union([Type.Null(), Timestamp]),
    fencing: Type.Integer(),
    document: RouteDocumentSchema,
  },
  { additionalProperties: false },
);

export const SaveRouteDraftBody = Type.Object(
  { revision: Revision, fencing: Fencing, document: RouteDocumentSchema },
  { additionalProperties: false },
);
export const RouteFencingBody = Type.Object({ fencing: Fencing }, { additionalProperties: false });
export const PublishBody = Type.Object(
  {
    fencing: Fencing,
    note: Type.Optional(Type.Union([Type.Null(), Type.String({ maxLength: 500 })])),
  },
  { additionalProperties: false },
);

export const SavedRouteSchema = Type.Object(
  { revision: Type.Integer() },
  { additionalProperties: false },
);
export const RouteLeaseSchema = Type.Object(
  { leaseExpiresAt: Timestamp },
  { additionalProperties: false },
);
export const RouteTakenOverSchema = Type.Object(
  { fencing: Type.Integer(), leaseExpiresAt: Timestamp },
  { additionalProperties: false },
);
export const DiscardedSchema = Type.Object(
  { deleted: Type.Boolean(), draft: Type.Optional(RouteDraftSchema) },
  { additionalProperties: false },
);

export const FindingsSchema = Type.Object(
  {
    mapVersion: Type.Integer(),
    findings: Type.Array(
      Type.Object(
        {
          rule: Type.Unsafe<RouteFindingRule>({ type: "string", enum: [...ROUTE_FINDING_RULES] }),
          severity: Type.Union([Type.Literal("blocks"), Type.Literal("warning")]),
          message: Type.String(),
          poiId: Type.Optional(Uuid),
          node: Type.Optional(Type.Integer()),
        },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
);

export const PublishedSchema = Type.Object(
  {
    routeId: Uuid,
    number: Type.Integer(),
    versionId: Uuid,
    mapVersion: Type.Integer(),
    stopCount: Type.Integer(),
    legCount: Type.Integer(),
  },
  { additionalProperties: false },
);
