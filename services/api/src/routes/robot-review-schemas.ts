/**
 * JSON Schemas of the F-15a robot review routes (design Technical Plan §10,
 * §14's contract table; plan item 39). OpenAPI is generated from them, so a
 * change here is a contract change (rule 18).
 */
import { Type } from "typebox";
import { GRAPH_FILE_NAME, MAP_IMPORT_BODY_LIMIT } from "./map-schemas.js";
import { Uuid } from "./schemas.js";

const VersionNumber = Type.Integer({ minimum: 1, maximum: 2_147_483_647 });
const ChangeKey = Type.String({ minLength: 3, maxLength: 300 });

export const ReviewParams = Type.Object(
  { siteId: Uuid, reviewId: Uuid },
  { additionalProperties: false },
);

export const CreateReviewBody = Type.Object(
  {
    robotId: Uuid,
    graph: Type.Object(
      {
        fileName: Type.String({ pattern: GRAPH_FILE_NAME }),
        /** The robot's graph file, base64-encoded; at most 4 MiB decoded, checked by the handler. */
        fileBase64: Type.String({ minLength: 1, maxLength: MAP_IMPORT_BODY_LIMIT }),
      },
      { additionalProperties: false },
    ),
    /** The version the robot's file was copied from, when it has no stamp and no handover. */
    baseVersion: Type.Optional(VersionNumber),
  },
  { additionalProperties: false },
);

export const CreatedReviewSchema = Type.Object({ id: Uuid }, { additionalProperties: false });

const ChangeSchema = Type.Object(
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
);

const ConflictSchema = Type.Object(
  {
    key: Type.String(),
    base: Type.Unknown(),
    robot: Type.Unknown(),
    draft: Type.Unknown(),
    reason: Type.Union([
      Type.Literal("both_changed"),
      Type.Literal("deleted_but_connected"),
      // F-15b: a robot deleting or moving a node that carries a POI.
      Type.Literal("poi_node_deleted"),
      Type.Literal("poi_node_moved"),
    ]),
  },
  { additionalProperties: false },
);

const ReviewState = Type.Union([
  Type.Literal("proposed"),
  Type.Literal("accepted"),
  Type.Literal("dismissed"),
  Type.Literal("superseded"),
  Type.Literal("expired"),
]);

export const ReviewSchema = Type.Object(
  {
    id: Uuid,
    robotId: Uuid,
    baseVersion: Type.Integer(),
    baseSource: Type.Union([
      Type.Literal("stamp"),
      Type.Literal("handover"),
      Type.Literal("chosen"),
    ]),
    /** A stamp that disagrees with the robot's latest handover, in words. */
    baseNote: Type.Union([Type.Null(), Type.String()]),
    /** The draft revision compared against; null when the Map has no draft. */
    draftRevision: Type.Union([Type.Null(), Type.Integer()]),
    changes: Type.Array(ChangeSchema),
    conflicts: Type.Array(ConflictSchema),
    collisions: Type.Object(
      { draftOnly: Type.Array(Type.Integer()), published: Type.Array(Type.Integer()) },
      { additionalProperties: false },
    ),
    outsideWindow: Type.Array(Type.Integer()),
    /** No change in meaning against the base: dismissing confirms the robot holds the base. */
    noChange: Type.Boolean(),
    state: ReviewState,
  },
  { additionalProperties: false },
);

export const AcceptReviewBody = Type.Object(
  {
    draftRevision: Type.Union([Type.Null(), Type.Integer({ minimum: 1 })]),
    accept: Type.Array(ChangeKey, { maxItems: 10_000 }),
    choices: Type.Record(ChangeKey, Type.Union([Type.Literal("robot"), Type.Literal("draft")])),
  },
  { additionalProperties: false },
);

export const AcceptedReviewSchema = Type.Object(
  {
    draftRevision: Type.Integer(),
    /** Draft-only nodes given new ids: old id → new id. */
    renumbered: Type.Record(Type.String(), Type.Integer()),
  },
  { additionalProperties: false },
);

export const DismissedReviewSchema = Type.Object(
  { state: Type.Literal("dismissed"), noChange: Type.Boolean() },
  { additionalProperties: false },
);
