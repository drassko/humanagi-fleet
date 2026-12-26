/**
 * JSON Schemas of the F-15a map editor routes (design Technical Plan §14's
 * contract table; plan item 22). OpenAPI is generated from them, so a change
 * here is a contract change (rule 18). The draft document itself is checked by
 * its generated validator (`@humanagi/shared/maps/editor`), so its schema here
 * names the object only.
 */
import type { MapDocument } from "@humanagi/shared/maps/editor";
import { Type } from "typebox";
import { Timestamp, Uuid } from "./schemas.js";

const NullableString = Type.Union([Type.Null(), Type.String()]);
const NullableInteger = Type.Union([Type.Null(), Type.Integer()]);
const VersionNumber = Type.Integer({ minimum: 1, maximum: 2_147_483_647 });
const Fencing = Type.Integer({ minimum: 0, maximum: 2_147_483_647 });
const Revision = Type.Integer({ minimum: 1, maximum: 2_147_483_647 });

/** The draft document (packages/shared/src/maps/editor/document.ts); validated in full by the handler. */
export const DocumentSchema = Type.Unsafe<MapDocument>({
  type: "object",
  // Without it the response serializer would write an object with no properties as {}.
  additionalProperties: true,
  description:
    "The draft document: nodes, edges, zones, notes, settings, extraKeys and header (F-15a design §3).",
});

export const MapParams = Type.Object(
  { siteId: Uuid, mapId: Uuid },
  { additionalProperties: false },
);
export const PublishParams = Type.Object(
  { siteId: Uuid, publishId: Uuid },
  { additionalProperties: false },
);
export const CompareParams = Type.Object(
  { siteId: Uuid, number: VersionNumber, other: VersionNumber },
  { additionalProperties: false },
);
export const RobotParams = Type.Object(
  { siteId: Uuid, robotId: Uuid },
  { additionalProperties: false },
);

export const DraftSchema = Type.Object(
  {
    mapId: Uuid,
    baseVersion: Type.Integer(),
    /** A rollback draft: its base is the version rolled back to (design §11). */
    isRollback: Type.Boolean(),
    revision: Type.Integer(),
    state: Type.Union([
      Type.Literal("editing"),
      Type.Literal("publishing"),
      Type.Literal("closed"),
    ]),
    /** Who holds a live lease, or null. */
    holder: Type.Union([
      Type.Null(),
      Type.Object({ personId: Uuid, name: NullableString }, { additionalProperties: false }),
    ]),
    leaseExpiresAt: Type.Union([Type.Null(), Timestamp]),
    fencing: Type.Integer(),
    document: DocumentSchema,
  },
  { additionalProperties: false },
);

export const SaveDraftBody = Type.Object(
  { revision: Revision, fencing: Fencing, document: DocumentSchema },
  { additionalProperties: false },
);
export const SavedSchema = Type.Object(
  { revision: Type.Integer() },
  { additionalProperties: false },
);

export const FencingBody = Type.Object({ fencing: Fencing }, { additionalProperties: false });

export const LeaseSchema = Type.Object(
  { leaseExpiresAt: Timestamp },
  { additionalProperties: false },
);
export const TakenOverSchema = Type.Object(
  { fencing: Type.Integer(), leaseExpiresAt: Timestamp },
  { additionalProperties: false },
);

export const ReserveIdsBody = Type.Object(
  { fencing: Fencing, count: Type.Integer({ minimum: 1, maximum: 500 }) },
  { additionalProperties: false },
);
export const ReservedSchema = Type.Object(
  { first: Type.Integer(), count: Type.Integer() },
  { additionalProperties: false },
);

const FindingItem = Type.Object(
  {
    rule: Type.String(),
    id: Type.String(),
    severity: Type.Union([
      Type.Literal("blocks"),
      Type.Literal("inheritable"),
      Type.Literal("warning"),
    ]),
    detail: Type.String(),
  },
  { additionalProperties: false },
);
export const FindingsSchema = Type.Object(
  {
    blocking: Type.Array(FindingItem),
    inheritable: Type.Array(FindingItem),
    warnings: Type.Array(FindingItem),
  },
  { additionalProperties: false },
);

export const PublishBody = Type.Object(
  {
    fencing: Fencing,
    revision: Revision,
    note: Type.Optional(Type.String({ maxLength: 500 })),
    /** The identities of the inherited findings the person acknowledges (`island:node:12`). */
    acknowledged: Type.Array(Type.String({ maxLength: 200 }), { maxItems: 10_000 }),
    /** After a re-map: the old Map's zone ids, acknowledged (design §12). */
    oldZoneIds: Type.Optional(Type.Array(Uuid, { maxItems: 10_000 })),
  },
  { additionalProperties: false },
);
export const PublishRequestedSchema = Type.Object(
  { publishId: Uuid, versionId: Uuid },
  { additionalProperties: false },
);
export const PublishSchema = Type.Object(
  {
    id: Uuid,
    state: Type.Union([Type.Literal("queued"), Type.Literal("committed"), Type.Literal("failed")]),
    versionNumber: NullableInteger,
    failureReason: NullableString,
    failureDetail: Type.Unknown(),
    findings: Type.Array(FindingItem),
  },
  { additionalProperties: false },
);

export const ChangesSchema = Type.Object(
  {
    changes: Type.Array(
      Type.Object(
        {
          key: Type.String(),
          kind: Type.Union([
            Type.Literal("added"),
            Type.Literal("removed"),
            Type.Literal("moved"),
            Type.Literal("changed"),
          ]),
          before: Type.Unknown(),
          after: Type.Unknown(),
        },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
);

const Point = Type.Array(Type.Number(), { minItems: 2, maxItems: 2 });
export const ZonesSchema = Type.Object(
  {
    items: Type.Array(
      Type.Object(
        {
          id: Uuid,
          kind: Type.Union([Type.Literal("wall"), Type.Literal("no_go"), Type.Literal("speed")]),
          geometry: Type.Union([
            Type.Object(
              { type: Type.Literal("LineString"), coordinates: Type.Array(Point) },
              { additionalProperties: false },
            ),
            Type.Object(
              { type: Type.Literal("Polygon"), coordinates: Type.Array(Type.Array(Point)) },
              { additionalProperties: false },
            ),
          ]),
          speedLimitMps: Type.Union([Type.Null(), Type.Number()]),
          zMin: Type.Union([Type.Null(), Type.Number()]),
          zMax: Type.Union([Type.Null(), Type.Number()]),
          name: NullableString,
        },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
);
export const NotesSchema = Type.Object(
  {
    items: Type.Array(
      Type.Object(
        { id: Uuid, x: Type.Number(), y: Type.Number(), text: Type.String() },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
);

export const HandoverBody = Type.Object({ robotId: Uuid }, { additionalProperties: false });
/** The graph file as the robot loads it (design §7); keys sorted at every level. */
export const GraphFileSchema = Type.Unsafe<unknown>({
  type: "object",
  additionalProperties: true,
  description: "The generated graph file, with the robot's id window as next_node_id.",
});

const HandoverItem = Type.Object(
  {
    id: Uuid,
    robotId: Uuid,
    versionNumber: Type.Integer(),
    kind: Type.Union([Type.Literal("export"), Type.Literal("review_accepted")]),
    windowStart: Type.Integer(),
    createdAt: Timestamp,
    createdBy: Uuid,
  },
  { additionalProperties: false },
);
export const HandoverListQuery = Type.Object(
  {
    cursor: Type.Optional(Type.String({ maxLength: 200 })),
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 1000 })),
  },
  { additionalProperties: false },
);
export const HandoverListSchema = Type.Object(
  { items: Type.Array(HandoverItem), nextCursor: NullableString },
  { additionalProperties: false },
);
export const LatestHandoversSchema = Type.Object(
  { items: Type.Array(HandoverItem) },
  { additionalProperties: false },
);
