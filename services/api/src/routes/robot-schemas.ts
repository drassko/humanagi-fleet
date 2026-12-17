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
    /** The latest telemetry sample's pose; null until telemetry is stored (F-08 build phase 4). */
    pose: Type.Null(),
  },
  { additionalProperties: false },
);
