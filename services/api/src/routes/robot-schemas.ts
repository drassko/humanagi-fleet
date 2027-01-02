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
    /**
     * F-18a (ADR-0027): the platform signing key, to verify delivery offers: its ID
     * and the raw 32-byte Ed25519 public key in base64. Left out when no key is installed.
     */
    signingKey: Type.Optional(
      Type.Object(
        {
          keyId: Type.String({ pattern: "^[0-9a-f]{16}$" }),
          publicKey: Type.String({ minLength: 44, maxLength: 44 }),
        },
        { additionalProperties: false },
      ),
    ),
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

export const LatestCommandSchema = Type.Object(
  {
    ...CommandSchema.properties,
    /** The issuer's display name; null when they are no longer a member. */
    issuedBy: Type.Union([Type.String(), Type.Null()]),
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

// F-10 (Technical Plan §2): presence v2. Null means "not reported", which the
// console treats as unknown; it is not the same as an empty list.
const NullableString = Type.Union([Type.String(), Type.Null()]);
const NullableBoolean = Type.Union([Type.Boolean(), Type.Null()]);

export const SupportedCommandSchema = Type.Object(
  {
    verb: Type.String(),
    /** The effect the robot declares, lower-case v1 name; null when unspecified or unknown. */
    effect: NullableString,
  },
  { additionalProperties: false },
);

export const ProgressSchema = Type.Object(
  {
    reached: Type.Integer({ minimum: 0 }),
    total: Type.Integer({ minimum: 0 }),
    /** F-18b: what the counts count: navigate steps reached (`waypoint`) or every mission step (`step`). */
    unit: Type.Union([Type.Literal("waypoint"), Type.Literal("step")]),
  },
  { additionalProperties: false },
);

/** The presence v2 fields both reads return. */
const presenceV2 = {
  connected: Type.Boolean(),
  /** The lease end; the robot counts as online while connected and before it (server clock). */
  onlineUntil: Type.Union([Timestamp, Type.Null()]),
  connectedAt: Type.Union([Timestamp, Type.Null()]),
  /** The last snapshot-driven change; a lease renewal does not move it. */
  stateChangedAt: Type.Union([Timestamp, Type.Null()]),
  supportedCommands: Type.Union([Type.Array(SupportedCommandSchema), Type.Null()]),
  allowedCommands: Type.Union([Type.Array(Type.String()), Type.Null()]),
  errorReason: NullableString,
  errorResetRequired: NullableBoolean,
  maintenanceReason: NullableString,
  charging: NullableBoolean,
  missionName: NullableString,
  progress: Type.Union([ProgressSchema, Type.Null()]),
};

export const RobotStateSchema = Type.Object(
  {
    ...presenceV2,
    /** The database's clock when the read ran, for the console's lease timer. */
    serverTime: Timestamp,
    /** The robot's own text; shown as plain text, never logged. */
    errorMessage: NullableString,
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
    /** The latest command of each verb F-10 offers (F-10 Technical Plan §3.2). */
    latestCommands: Type.Object(
      {
        stopRequest: Type.Union([LatestCommandSchema, Type.Null()]),
        endMission: Type.Union([LatestCommandSchema, Type.Null()]),
        reset: Type.Union([LatestCommandSchema, Type.Null()]),
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);

// F-10 (Technical Plan §3.1): the fleet read.
export const FleetQuery = Type.Object(
  { siteId: Type.Optional(Uuid), robotId: Type.Optional(Uuid) },
  { additionalProperties: false },
);

export const FleetStopSchema = Type.Object(
  {
    commandId: Uuid,
    state: CommandStateSchema,
    issuedAt: Timestamp,
    expiresAt: Timestamp,
    /** The issuer's display name; null when they are no longer a member. */
    issuedBy: NullableString,
  },
  { additionalProperties: false },
);

export const FleetRobotSchema = Type.Object(
  {
    id: Uuid,
    name: Type.String(),
    siteId: Uuid,
    role: Type.Union([Type.Literal("inspection"), Type.Literal("guide")]),
    model: Type.Object(
      { code: Type.String(), name: Type.String() },
      { additionalProperties: false },
    ),
    ...presenceV2,
    lastSeenAt: Type.Union([Timestamp, Type.Null()]),
    activity: NullableString,
    paused: Type.Boolean(),
    runId: Type.Union([Uuid, Type.Null()]),
    manualRun: Type.Boolean(),
    errorId: NullableString,
    errorSince: Type.Union([Timestamp, Type.Null()]),
    batteryPercent: Type.Union([Type.Integer({ minimum: 0, maximum: 100 }), Type.Null()]),
    link: Type.Object(
      {
        type: NullableString,
        signalPercent: Type.Union([Type.Integer({ minimum: 0, maximum: 100 }), Type.Null()]),
      },
      { additionalProperties: false },
    ),
    /** The robot's latest stop request, or null. */
    latestStop: Type.Union([FleetStopSchema, Type.Null()]),
  },
  { additionalProperties: false },
);

export const FleetSchema = Type.Object(
  {
    /** The database's clock when the read ran, for the console's lease timer. */
    serverTime: Timestamp,
    /** The sites the person holds fleet.view at, by name. */
    sites: Type.Array(
      Type.Object({ id: Uuid, name: Type.String() }, { additionalProperties: false }),
    ),
    robots: Type.Array(FleetRobotSchema),
    /** More than 1,000 robots: the first 1,000 by name are returned. */
    truncated: Type.Boolean(),
  },
  { additionalProperties: false },
);

// --- Captures and uploads (F-12 §10) --------------------------------------------

/** One verified capture; `fileUrl` is a signed same-origin link, null without object storage. */
export const CaptureItemSchema = Type.Object(
  {
    id: Uuid,
    runId: Uuid,
    fileId: Type.String(),
    poi: Type.Union([Type.String(), Type.Null()]),
    task: Type.Union([Type.String(), Type.Null()]),
    slot: Type.String(),
    output: Type.String(),
    dataKind: Type.String(),
    contentType: Type.String(),
    size: Type.Integer({ minimum: 0 }),
    verifiedAt: Timestamp,
    fileUrl: Type.Union([Type.String(), Type.Null()]),
    /** F-15b: the POI the capture was linked to; null while unlinked or unmatched. */
    linkedPoi: Type.Union([
      Type.Object(
        {
          id: Uuid,
          name: Type.String(),
          method: Type.Union([
            Type.Literal("poi_id"),
            Type.Literal("node_given"),
            Type.Literal("node_current_then"),
          ]),
        },
        { additionalProperties: false },
      ),
      Type.Null(),
    ]),
    /** F-15b: why the capture has no POI; null while no link row exists or when linked. */
    poiReason: Type.Union([
      Type.Object(
        {
          code: Type.Union([
            Type.Literal("poi_unknown"),
            Type.Literal("graph_mismatch"),
            Type.Literal("no_poi_at_node"),
            Type.Literal("no_node_named"),
            Type.Literal("name_repeated"),
            Type.Literal("no_poi_ref"),
            Type.Literal("no_version"),
          ]),
          detail: Type.Object(
            {
              n: Type.Optional(Type.Integer()),
              v: Type.Optional(Type.Integer()),
              label: Type.Optional(Type.String()),
            },
            { additionalProperties: false },
          ),
        },
        { additionalProperties: false },
      ),
      Type.Null(),
    ]),
  },
  { additionalProperties: false },
);

export const CapturePageSchema = Type.Object(
  {
    items: Type.Array(CaptureItemSchema),
    nextCursor: Type.Union([Type.String(), Type.Null()]),
  },
  { additionalProperties: false },
);

export const CaptureQuery = Type.Object(
  {
    cursor: Type.Optional(Type.String({ minLength: 1, maxLength: 1024 })),
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100, default: 6 })),
  },
  { additionalProperties: false },
);

export const UploadRefusalSchema = Type.Object(
  {
    runId: Type.Union([Uuid, Type.Null()]),
    fileId: Type.String(),
    reason: Type.String(),
    count: Type.Integer({ minimum: 1 }),
    lastAt: Timestamp,
  },
  { additionalProperties: false },
);

/** What the robot still owes for its runs at the site (F-12 §10). */
export const UploadStatusSchema = Type.Object(
  {
    listedFiles: Type.Integer({ minimum: 0 }),
    listedBytes: Type.Integer({ minimum: 0 }),
    runsAwaiting: Type.Integer({ minimum: 0 }),
    kitChanged: Type.Boolean(),
    refusals: Type.Array(UploadRefusalSchema),
  },
  { additionalProperties: false },
);
