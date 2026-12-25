/**
 * JSON Schemas of the history reads (F-14b Technical Plan §2, §3; plan item 4).
 * OpenAPI is generated from them, so a change here is a contract change (rule
 * 18). Times inside a robot's arrays are whole seconds after `from`.
 */
import { Type } from "typebox";
import { Timestamp, Uuid } from "./schemas.js";

const UUID_PATTERN = "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}";

// Comma-separated robot ids. As F-14a's, the pattern takes any count and the
// length stops only absurd input, so more than 20 is answered
// `too-many-robots`, not a validation error.
const Robots = Type.String({
  pattern: `^${UUID_PATTERN}(,${UUID_PATTERN})*$`,
  maxLength: 1000 * 37,
  description: "1–20 robot ids, comma-separated",
});

export const HistoryQuery = Type.Object(
  { from: Timestamp, to: Timestamp, robots: Robots },
  { additionalProperties: false },
);

export const HistoryAtQuery = Type.Object(
  { t: Timestamp, robots: Robots },
  { additionalProperties: false },
);

const Num = Type.Union([Type.Number(), Type.Null()]);
const Int = Type.Integer({ minimum: 0 });
const NullableInt = Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]);
const NullableString = Type.Union([Type.String(), Type.Null()]);
const Frame = Type.Union([Type.Literal("map"), Type.Literal("geo"), Type.Literal("unknown")]);
const Basis = Type.Union([Type.Literal("reported"), Type.Literal("assumed"), Type.Null()]);
const Reason = Type.Union([
  Type.Literal("unknown_version"),
  Type.Literal("before_first_map"),
  Type.Null(),
]);
const Strict = { additionalProperties: false } as const;

const RobotHistory = Type.Object(
  {
    robotId: Uuid,
    topSpeedMps: Num,
    points: Type.Object(
      { t: Type.Array(Int), x: Type.Array(Num), y: Type.Array(Num), h: Type.Array(Num) },
      Strict,
    ),
    placement: Type.Array(
      Type.Object(
        {
          first: Int,
          last: Int,
          frame: Frame,
          /** Index into `maps`. */
          map: NullableInt,
          basis: Basis,
          reason: Reason,
        },
        Strict,
      ),
    ),
    stops: Type.Array(
      Type.Object(
        {
          from: Int,
          to: Int,
          x: Type.Number(),
          y: Type.Number(),
          map: Int,
          openStart: Type.Boolean(),
          openEnd: Type.Boolean(),
        },
        Strict,
      ),
    ),
    gaps: Type.Array(
      Type.Object(
        {
          from: Int,
          to: Int,
          kind: Type.Union([
            Type.Literal("no_position"),
            Type.Literal("not_localized"),
            Type.Literal("off_frame"),
          ]),
        },
        Strict,
      ),
    ),
    states: Type.Array(
      Type.Object(
        {
          from: Int,
          to: Int,
          kind: Type.Union([
            Type.Literal("state"),
            Type.Literal("unknown"),
            Type.Literal("offline"),
            Type.Literal("other_site"),
          ]),
          activity: Type.Optional(NullableString),
          paused: Type.Optional(Type.Boolean()),
          error: Type.Optional(
            Type.Object({ reason: NullableString, message: NullableString }, Strict),
          ),
          runId: Type.Optional(NullableString),
          missionName: Type.Optional(NullableString),
        },
        Strict,
      ),
    ),
    events: Type.Object(
      {
        t: Type.Array(Int),
        /** Index into `eventTypes`. */
        type: Type.Array(Int),
        node: Type.Array(Type.Union([Type.Integer(), Type.Null()])),
        /** Index into `strings`. */
        nodeName: Type.Array(NullableInt),
        reason: Type.Array(NullableInt),
        runId: Type.Array(NullableInt),
        previousBoot: Type.Array(Type.Boolean()),
      },
      Strict,
    ),
    eventGaps: Type.Array(Type.Object({ from: Int, to: Int }, Strict)),
    commands: Type.Array(
      Type.Object(
        {
          /** `created_at`, in seconds after `from`. */
          at: Int,
          verb: Type.String(),
          state: Type.String(),
          answeredAt: NullableInt,
          rejectReason: NullableString,
        },
        Strict,
      ),
    ),
  },
  Strict,
);

export const HistorySchema = Type.Object(
  {
    from: Timestamp,
    to: Timestamp,
    bucketSeconds: Type.Integer({ minimum: 1 }),
    maps: Type.Array(Type.Object({ mapId: Uuid, name: Type.String() }, Strict)),
    periods: Type.Array(
      Type.Object(
        { mapId: Uuid, versionNumber: Type.Integer({ minimum: 1 }), currentFrom: Timestamp },
        Strict,
      ),
    ),
    eventTypes: Type.Array(Type.String()),
    strings: Type.Array(Type.String()),
    robots: Type.Array(RobotHistory),
  },
  Strict,
);

export const HistoryAtSchema = Type.Object(
  {
    t: Timestamp,
    robots: Type.Array(
      Type.Object(
        {
          robotId: Uuid,
          at: Type.Union([Timestamp, Type.Null()]),
          ageSeconds: Num,
          frame: Type.Union([Frame, Type.Null()]),
          x: Num,
          y: Num,
          h: Num,
          mapId: Type.Union([Uuid, Type.Null()]),
          basis: Basis,
          reason: Reason,
        },
        Strict,
      ),
    ),
  },
  Strict,
);
