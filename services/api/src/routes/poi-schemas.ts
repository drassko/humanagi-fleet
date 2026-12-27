/**
 * JSON Schemas of the F-15b reads (design TP §8; plan item 11). OpenAPI is
 * generated from them, so a change here is a contract change (rule 18).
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
        },
        { additionalProperties: false },
      ),
    ),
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
