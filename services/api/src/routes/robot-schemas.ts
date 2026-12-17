/**
 * JSON Schemas of the F-07 routes (Technical Plan §5, plan items 23–25).
 * OpenAPI is generated from them, so a change here is a contract change (rule 18).
 */
import { Type } from "typebox";
import { Timestamp, Uuid } from "./schemas.js";

export const RobotRoleSchema = Type.Union([Type.Literal("inspection"), Type.Literal("guide")]);

export const CertificateStateSchema = Type.Union([
  Type.Literal("retired"),
  Type.Literal("valid"),
  Type.Literal("expired"),
  Type.Literal("token_issued"),
  Type.Literal("revoked"),
  Type.Literal("not_enrolled"),
]);

export const RobotSchema = Type.Object(
  {
    id: Uuid,
    name: Type.String(),
    model: Type.Object(
      { id: Uuid, code: Type.String(), name: Type.String() },
      { additionalProperties: false },
    ),
    hardwareSerial: Type.String(),
    role: RobotRoleSchema,
    legacyName: Type.Union([Type.String(), Type.Null()]),
    certificateState: CertificateStateSchema,
    notAfter: Type.Union([Timestamp, Type.Null()]),
    tokenExpiresAt: Type.Union([Timestamp, Type.Null()]),
  },
  { additionalProperties: false },
);

export const RobotListSchema = Type.Object(
  { items: Type.Array(RobotSchema), nextCursor: Type.Union([Type.String(), Type.Null()]) },
  { additionalProperties: false },
);

export const RobotModelSchema = Type.Object(
  {
    id: Uuid,
    code: Type.String(),
    name: Type.String(),
    footprintM: Type.Union([Type.Array(Type.Number()), Type.Null()]),
    maxSpeedMps: Type.Union([Type.Number(), Type.Null()]),
    stepHeightM: Type.Union([Type.Number(), Type.Null()]),
    energyProfile: Type.Union([Type.Object({}, { additionalProperties: true }), Type.Null()]),
    specsStatus: Type.Union([Type.Literal("to_confirm"), Type.Literal("confirmed")]),
  },
  { additionalProperties: false },
);

export const RobotModelListSchema = Type.Array(RobotModelSchema);

export const RobotParams = Type.Object(
  { siteId: Uuid, robotId: Uuid },
  { additionalProperties: false },
);

const RobotName = Type.String({ minLength: 1, maxLength: 64 });
const LegacyName = Type.String({ minLength: 1, maxLength: 64 });

export const RegisterRobotBody = Type.Object(
  {
    name: RobotName,
    modelId: Uuid,
    hardwareSerial: Type.String({ minLength: 1, maxLength: 128 }),
    role: RobotRoleSchema,
    legacyName: Type.Optional(LegacyName),
  },
  { additionalProperties: false },
);

export const UpdateRobotBody = Type.Object(
  {
    name: Type.Optional(RobotName),
    legacyName: Type.Optional(Type.Union([LegacyName, Type.Null()])),
  },
  { additionalProperties: false, minProperties: 1 },
);

export const MoveRobotBody = Type.Object({ toSiteId: Uuid }, { additionalProperties: false });

export const IssuedTokenSchema = Type.Object(
  { token: Type.String(), tokenId: Uuid, expiresAt: Timestamp },
  { additionalProperties: false },
);

export const EnrollBody = Type.Object(
  {
    token: Type.String({ minLength: 1, maxLength: 512 }),
    csr: Type.String({ minLength: 1, maxLength: 8192 }),
  },
  { additionalProperties: false },
);

export const EnrollResultSchema = Type.Object(
  {
    certificate: Type.String(),
    chain: Type.String(),
    robot: Type.Object(
      { id: Uuid, tenantId: Uuid, name: Type.String() },
      { additionalProperties: false },
    ),
    notAfter: Timestamp,
  },
  { additionalProperties: false },
);

/**
 * A robot's current state (F-08 §8): presence and the latest StateSnapshot as
 * robot-link wrote them. Revisions for commands come from here: `runId` for
 * pause, resume, skip POI and end mission; `errorId` for reset.
 */
/**
 * A robot's position (F-08 §9): in the map frame (metres, radians), geographic
 * (WGS 84 degrees, metres), or unknown; `at` is when the robot took it. The
 * same shape as a `robot.pose` live event's pose.
 */
const Closed = { additionalProperties: false } as const;
export const RobotPoseSchema = Type.Union([
  Type.Object(
    {
      at: Timestamp,
      frame: Type.Literal("map"),
      x: Type.Number(),
      y: Type.Number(),
      heading: Type.Number(),
      mapVersion: Type.Integer({ minimum: 0 }),
      confidence: Type.Number({ minimum: 0, maximum: 1 }),
    },
    Closed,
  ),
  Type.Object(
    {
      at: Timestamp,
      frame: Type.Literal("geo"),
      lat: Type.Number({ minimum: -90, maximum: 90 }),
      lon: Type.Number({ minimum: -180, maximum: 180 }),
      heading: Type.Number(),
      accuracy: Type.Number({ minimum: 0 }),
    },
    Closed,
  ),
  Type.Object({ at: Timestamp, frame: Type.Literal("unknown") }, Closed),
]);

export const RobotStateSchema = Type.Object(
  {
    online: Type.Boolean(),
    lastSeenAt: Type.Union([Timestamp, Type.Null()]),
    activity: Type.Union([Type.String(), Type.Null()]),
    paused: Type.Boolean(),
    runId: Type.Union([Uuid, Type.Null()]),
    manualRun: Type.Boolean(),
    missionResult: Type.Union([Type.String(), Type.Null()]),
    errorId: Type.Union([Type.String(), Type.Null()]),
    errorSince: Type.Union([Timestamp, Type.Null()]),
    batteryPercent: Type.Union([Type.Integer({ minimum: 0, maximum: 100 }), Type.Null()]),
    link: Type.Object(
      {
        type: Type.Union([Type.String(), Type.Null()]),
        signalPercent: Type.Union([Type.Integer({ minimum: 0, maximum: 100 }), Type.Null()]),
      },
      { additionalProperties: false },
    ),
    /** The latest telemetry sample's pose, with the time it was taken; null when there is none. */
    pose: Type.Union([RobotPoseSchema, Type.Null()]),
  },
  { additionalProperties: false },
);

// F-08 (§7): commands to a robot. A change here is a contract change (rule 18).
export const CommandVerbSchema = Type.Union([
  Type.Literal("dispatch"),
  Type.Literal("pause"),
  Type.Literal("resume"),
  Type.Literal("skip_poi"),
  Type.Literal("end_mission"),
  Type.Literal("stop_request"),
  Type.Literal("reset"),
]);

export const CommandStateSchema = Type.Union([
  Type.Literal("queued"),
  Type.Literal("accepted"),
  Type.Literal("rejected"),
  Type.Literal("completed"),
  Type.Literal("expired"),
]);

export const CommandBody = Type.Object(
  {
    /** Chosen by the client; repeating a request with the same ID returns the stored command. */
    commandId: Uuid,
    verb: CommandVerbSchema,
    /** Default 10 000, or 30 000 for dispatch. */
    ttlMs: Type.Optional(Type.Integer({ minimum: 1_000, maximum: 60_000 })),
    /**
     * What the command applies to: the run ID for pause, resume, skip POI and
     * end mission; the latched error ID for reset; the mission file's SHA-256
     * for dispatch; none for a stop request.
     */
    revision: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
    dispatch: Type.Optional(
      Type.Object(
        { missionName: Type.String({ minLength: 1, maxLength: 255 }), runId: Uuid },
        { additionalProperties: false },
      ),
    ),
    skipPoi: Type.Optional(
      Type.Object(
        {
          poiId: Type.String({ minLength: 1, maxLength: 64 }),
          reason: Type.String({ maxLength: 256 }),
        },
        { additionalProperties: false },
      ),
    ),
    stopRequest: Type.Optional(
      Type.Object({ reason: Type.String({ maxLength: 256 }) }, { additionalProperties: false }),
    ),
    /** Rule 7: the operator confirms the area is safe. */
    reset: Type.Optional(
      Type.Object({ areaConfirmedSafe: Type.Literal(true) }, { additionalProperties: false }),
    ),
  },
  { additionalProperties: false },
);

export const CommandSchema = Type.Object(
  {
    commandId: Uuid,
    robotId: Uuid,
    verb: CommandVerbSchema,
    state: CommandStateSchema,
    revision: Type.String(),
    ttlMs: Type.Integer(),
    issuedAt: Timestamp,
    expiresAt: Timestamp,
    rejectReason: Type.Union([Type.String(), Type.Null()]),
    missionResult: Type.Union([Type.String(), Type.Null()]),
    answeredAt: Type.Union([Timestamp, Type.Null()]),
  },
  { additionalProperties: false },
);

export const CommandListSchema = Type.Object(
  { items: Type.Array(CommandSchema), nextCursor: Type.Union([Type.String(), Type.Null()]) },
  { additionalProperties: false },
);

export const CommandParams = Type.Object(
  { siteId: Uuid, robotId: Uuid, commandId: Uuid },
  { additionalProperties: false },
);
