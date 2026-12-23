/**
 * JSON Schemas of the live map's positions read (F-14a Technical Plan §5, plan
 * item 27). OpenAPI is generated from them, so a change here is a contract
 * change (rule 18).
 */
import { Type } from "typebox";
import { Timestamp, Uuid } from "./schemas.js";

/** The most robots one positions read answers for (F14a-R4); more is `too-many-robots`. */
export const MAX_POSITION_READ_ROBOTS = 50;

const UUID_PATTERN = "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}";

export const PositionsQuery = Type.Object(
  {
    mapId: Uuid,
    // Comma-separated robot ids. The pattern takes any count, so more than 50
    // is answered `too-many-robots`, not a validation error; the length bound
    // (1,000 ids) only stops absurd input.
    robots: Type.String({
      pattern: `^${UUID_PATTERN}(,${UUID_PATTERN})*$`,
      maxLength: 1000 * 37,
      description: "1–50 robot ids, comma-separated",
    }),
  },
  { additionalProperties: false },
);

/** Why a robot is not drawn on the Map (Technical Plan §8's table). */
export const NotOnMapReasonSchema = Type.Union([
  Type.Literal("no_position_at_site"),
  Type.Literal("before_first_map"),
  Type.Literal("not_localized"),
  Type.Literal("gps"),
  Type.Literal("replaced_map"),
  Type.Literal("unknown_version"),
]);

const Num = Type.Union([Type.Number(), Type.Null()]);

export const LatestPositionSchema = Type.Object(
  {
    at: Timestamp,
    frame: Type.Union([Type.Literal("map"), Type.Literal("geo"), Type.Literal("unknown")]),
    x: Num,
    y: Num,
    heading: Num,
    confidence: Num,
    /** The version number the robot reports; 0 when it reports none. */
    mapVersion: Type.Integer({ minimum: 0 }),
    basis: Type.Union([Type.Literal("reported"), Type.Literal("assumed"), Type.Null()]),
    onMap: Type.Boolean(),
    reason: Type.Optional(NotOnMapReasonSchema),
    reasonMapId: Type.Optional(Uuid),
  },
  { additionalProperties: false },
);

export const PositionsSchema = Type.Object(
  {
    serverTime: Timestamp,
    /** serverTime minus one hour; point times count seconds from it. */
    from: Timestamp,
    robots: Type.Array(
      Type.Object(
        {
          robotId: Uuid,
          /** The robot model's top speed; null until input 4 gives it. */
          topSpeedMps: Num,
          /** The newest position at this site at any age; null when none is recorded here. */
          latest: Type.Union([LatestPositionSchema, Type.Null()]),
          /** The last hour on the Map asked for, one point per 2 s at most, columnar and rounded. */
          points: Type.Object(
            {
              t: Type.Array(Type.Integer({ minimum: 0 })),
              x: Type.Array(Type.Number()),
              y: Type.Array(Type.Number()),
              h: Type.Array(Num),
            },
            { additionalProperties: false },
          ),
        },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
);
