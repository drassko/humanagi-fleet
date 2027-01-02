/**
 * JSON Schemas of the F-18a dispatch and run endpoints (design §7). OpenAPI is
 * generated from these, so a change here is a contract change (rule 18).
 */
import { Type } from "typebox";
import { Timestamp, Uuid } from "./schemas.js";

const NullableString = Type.Union([Type.Null(), Type.String()]);
const NullableInt = Type.Union([Type.Null(), Type.Integer({ minimum: 1 })]);

export const DispatchCheckQuery = Type.Object({ robotId: Uuid }, { additionalProperties: false });

export const DispatchBody = Type.Object(
  {
    robotId: Uuid,
    /** The run's thermal range, one of the check's choices; the descriptor default when left out. */
    thermalRange: Type.Optional(Type.String({ minLength: 1, maxLength: 32 })),
    /** Idempotence key: a repeat with the same body returns the same run. */
    requestId: Uuid,
  },
  { additionalProperties: false },
);

const RefusalSchema = Type.Object(
  {
    code: Type.String({ pattern: "^[a-z_]{1,48}$" }),
    detail: Type.String(),
    runId: Type.Optional(Uuid),
    nodeId: Type.Optional(Type.Integer()),
    stop: Type.Optional(Type.Integer({ minimum: 1 })),
    poiId: Type.Optional(Uuid),
  },
  { additionalProperties: false },
);

export const DispatchCheckSchema = Type.Object(
  {
    refusals: Type.Array(RefusalSchema),
    thermalRange: Type.Union([
      Type.Null(),
      Type.Object(
        { values: Type.Array(Type.String()), default: Type.String() },
        { additionalProperties: false },
      ),
    ]),
    mapVersion: NullableInt,
    versionOnRobot: NullableInt,
  },
  { additionalProperties: false },
);

export const DispatchedSchema = Type.Object({ runId: Uuid }, { additionalProperties: false });

export const RunParams = Type.Object(
  { siteId: Uuid, runId: Uuid },
  { additionalProperties: false },
);

export const RunListQuery = Type.Object(
  {
    robotId: Type.Optional(Uuid),
    active: Type.Optional(Type.Boolean()),
    cursor: Type.Optional(Type.String({ minLength: 1, maxLength: 1024 })),
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 1000, default: 100 })),
  },
  { additionalProperties: false },
);

const MissionStatus = Type.Union([
  Type.Literal("dispatched"),
  Type.Literal("running"),
  Type.Literal("paused"),
  Type.Literal("completed"),
  Type.Literal("aborted"),
  Type.Literal("failed"),
]);

export const RunSchema = Type.Object(
  {
    id: Uuid,
    robotId: Uuid,
    missionStatus: MissionStatus,
    missionReason: NullableString,
    missionEndedAt: Type.Union([Type.Null(), Timestamp]),
    dataStatus: Type.Union([
      Type.Literal("awaiting_files"),
      Type.Literal("all_accounted_for"),
      Type.Literal("abandoned"),
    ]),
    routeId: Uuid,
    routeName: Type.String(),
    routeVersion: Type.Integer({ minimum: 1 }),
    mapVersion: Type.Integer({ minimum: 1 }),
    thermalRange: NullableString,
    delivery: Type.Union([
      Type.Null(),
      Type.Object(
        {
          state: Type.Union([
            Type.Literal("offered"),
            Type.Literal("written"),
            Type.Literal("rejected"),
            Type.Literal("expired"),
          ]),
          reason: NullableString,
          deadline: Timestamp,
        },
        { additionalProperties: false },
      ),
    ]),
    versionOnRobot: NullableInt,
    /** What was sent per stop, aim step and slot, and the thermal range. */
    sent: Type.Unknown(),
    dispatchedBy: Type.Object(
      { personId: Uuid, name: NullableString },
      { additionalProperties: false },
    ),
    createdAt: Timestamp,
  },
  { additionalProperties: false },
);

export const RunListSchema = Type.Object(
  { items: Type.Array(RunSchema), nextCursor: NullableString },
  { additionalProperties: false },
);

// F-18b POI progress (design §5) -----------------------------------------------

const ReasonCode = Type.Union([
  Type.Literal("uploading"),
  Type.Literal("will_not_arrive"),
  Type.Literal("awaiting_analysis"),
  Type.Literal("captures_lost"),
  Type.Literal("skipped"),
  Type.Literal("run_never_started"),
  Type.Literal("uploads_not_supported"),
  Type.Literal("uploads_ended"),
  Type.Literal("end_unobserved"),
  Type.Literal("run_ended"),
  Type.Literal("completed_without_record"),
  Type.Literal("tasks_skipped"),
]);

/** A reason code and its parameters; the console renders the words (design §4). */
const ReasonSchema = Type.Object(
  {
    code: ReasonCode,
    params: Type.Record(Type.String(), Type.Union([Type.String(), Type.Integer(), Type.Null()])),
  },
  { additionalProperties: false },
);

const Count = Type.Integer({ minimum: 0 });

export const StopRowSchema = Type.Object(
  {
    stop: Type.Integer({ minimum: 1 }),
    poiId: Uuid,
    poiName: NullableString,
    nodeId: Type.Integer(),
    state: Type.Union([
      Type.Literal("pending"),
      Type.Literal("captured"),
      Type.Literal("uploaded"),
      Type.Literal("lost"),
      Type.Literal("skipped"),
      Type.Literal("not_started"),
      Type.Literal("not_captured"),
      Type.Literal("progress_unknown"),
      Type.Literal("on_robot"),
    ]),
    reason: Type.Union([Type.Null(), ReasonSchema]),
    extra: Type.Array(ReasonSchema),
    captures: Type.Object(
      { listed: Count, verified: Count, lost: Count },
      { additionalProperties: false },
    ),
    lost: Type.Array(
      Type.Object({ captureId: Uuid, reason: Type.String() }, { additionalProperties: false }),
    ),
    skips: Type.Array(
      Type.Object({ slot: NullableString, reason: Type.String() }, { additionalProperties: false }),
    ),
  },
  { additionalProperties: false },
);

/** `GET /v1/sites/{siteId}/runs/{runId}/progress` (F-18b §5). */
export const RunProgressSchema = Type.Object(
  {
    runId: Uuid,
    computedAt: Timestamp,
    counted: Count,
    total: Count,
    rows: Type.Array(StopRowSchema),
    unmatched: Type.Array(
      Type.Object(
        { kind: Type.Union([Type.Literal("capture"), Type.Literal("skip")]), ref: NullableString },
        { additionalProperties: false },
      ),
    ),
    waitingSince: Type.Union([Type.Null(), Timestamp]),
  },
  { additionalProperties: false },
);
