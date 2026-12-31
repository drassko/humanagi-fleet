/**
 * JSON Schemas of the F-15b reads (design TP §8; plan item 11), with F-15d's
 * capture settings and slot actions (TP §3, §4). OpenAPI is generated from
 * them, so a change here is a contract change (rule 18): additive within /v1.
 */
import { Type } from "typebox";
import { Uuid } from "./schemas.js";

const AimStepSchema = Type.Object(
  {
    bodyPitchDeg: Type.Optional(Type.Number()),
    gimbal: Type.Optional(
      Type.Object(
        { panDeg: Type.Number(), tiltDeg: Type.Number() },
        { additionalProperties: false },
      ),
    ),
    capture: Type.Array(Type.String()),
  },
  { additionalProperties: false },
);

/** A slot or parameter id; open maps are records, since the serializer drops unnamed properties. */
const Key = Type.String({ pattern: "^[a-z][a-z0-9_]{0,63}$" });
const TaskValue = Type.Union([Type.String(), Type.Number(), Type.Boolean(), Type.Null()]);
const Values = Type.Record(Key, TaskValue);

/** F-15d (TP §3): one capturing slot's entry in a published version. */
const VersionTaskSchema = Type.Object(
  {
    action: Type.String(),
    params: Values,
    effective: Values,
    sensorType: Type.Object(
      { id: Type.String(), version: Type.String() },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);

const TypeRef = Type.Object(
  { id: Type.String(), major: Type.Integer({ minimum: 0 }) },
  { additionalProperties: false },
);

export const VersionPoisSchema = Type.Object(
  {
    items: Type.Array(
      Type.Object(
        {
          poiId: Uuid,
          nodeId: Type.Integer({ minimum: 0 }),
          name: Type.String(),
          sensorPlatformType: Type.Union([Type.Null(), TypeRef]),
          aim: Type.Array(AimStepSchema),
          /** F-15d: one entry per capturing slot; empty for versions published before F-15d. */
          tasks: Type.Record(Key, VersionTaskSchema),
        },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
);

/** F-15d (TP §4): one parameter of a slot's POI action. */
const ParamViewSchema = Type.Object(
  {
    type: Type.Union([
      Type.Literal("number"),
      Type.Literal("integer"),
      Type.Literal("boolean"),
      Type.Literal("enum"),
      Type.Literal("string"),
    ]),
    values: Type.Optional(Type.Array(Type.String())),
    min: Type.Optional(Type.Number()),
    max: Type.Optional(Type.Number()),
    exclusiveMin: Type.Optional(Type.Number()),
    exclusiveMax: Type.Optional(Type.Number()),
    default: Type.Optional(TaskValue),
    unit: Type.Optional(
      Type.Union([
        Type.Literal("degC"),
        Type.Literal("deg"),
        Type.Literal("s"),
        Type.Literal("ms"),
        Type.Literal("m"),
        Type.Literal("Hz"),
        Type.Literal("dB"),
        Type.Literal("ratio"),
      ]),
    ),
    nullable: Type.Optional(Type.Boolean()),
    outOfRange: Type.Union([Type.Literal("clamp"), Type.Literal("reject")]),
    fixed: Type.Optional(TaskValue),
    confirmed: Type.Boolean(),
  },
  { additionalProperties: false },
);

const Axis = Type.Object(
  { minDeg: Type.Number(), maxDeg: Type.Number(), confirmed: Type.Boolean() },
  { additionalProperties: false },
);

export const SensorPlatformTypesSchema = Type.Object(
  {
    items: Type.Array(
      Type.Object(
        {
          id: Type.String(),
          major: Type.Integer({ minimum: 0 }),
          version: Type.String(),
          /** Whether the tenant holds a kit of this type now. */
          held: Type.Boolean(),
          slots: Type.Array(
            Type.Object(
              {
                slot: Type.String(),
                mountParent: Type.Union([Type.Null(), Type.String()]),
                mountConfirmed: Type.Boolean(),
                sensorType: Type.Union([
                  Type.Null(),
                  Type.Object(
                    {
                      id: Type.String(),
                      major: Type.Integer({ minimum: 0 }),
                      version: Type.String(),
                      name: Type.String(),
                    },
                    { additionalProperties: false },
                  ),
                ]),
                action: Type.Union([
                  Type.Null(),
                  Type.Object(
                    {
                      id: Type.String(),
                      params: Type.Record(Key, ParamViewSchema),
                      runLevel: Type.Array(Type.String()),
                    },
                    { additionalProperties: false },
                  ),
                ]),
              },
              { additionalProperties: false },
            ),
          ),
          gimbal: Type.Union([
            Type.Null(),
            Type.Object(
              { id: Type.String(), pan: Axis, tilt: Axis },
              { additionalProperties: false },
            ),
          ]),
          robotModels: Type.Array(Type.String()),
        },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
);

/** `?ids=humanagi.a2w-inspection-kit@1,…`: extra types a draft's POIs name. */
export const SensorPlatformTypesQuery = Type.Object(
  {
    ids: Type.Optional(
      Type.String({
        maxLength: 2_000,
        pattern: "^[A-Za-z0-9._-]+@[0-9]+(,[A-Za-z0-9._-]+@[0-9]+)*$",
      }),
    ),
  },
  { additionalProperties: false },
);
