/**
 * Schemas of the F-16 plan routes (TP §8; plan item 23). The request body is
 * the v1 contract's `route-plan-request` schema from `@humanagi/shared/routes`;
 * the plan row's `request` and `result` are free-form here (the contract
 * schemas check them in the tests), so the serializer keeps every property.
 */
import { routePlanRequestSchema, type RoutePlanRequest } from "@humanagi/shared/routes";
import { Type } from "typebox";
import { Uuid } from "./schemas.js";

/** The contract schema without its `$id`, which Fastify would otherwise register globally. */
function withoutId<T extends { $id: string }>(schema: T): Omit<T, "$id"> {
  const copy: Partial<T> = { ...schema };
  delete copy.$id;
  return copy as Omit<T, "$id">;
}

export const PlanRequestBody = Type.Unsafe<RoutePlanRequest>(withoutId(routePlanRequestSchema));

export const PlanParams = Type.Object(
  { siteId: Uuid, planId: Uuid },
  { additionalProperties: false },
);

export const PlanAccepted = Type.Object({ planId: Uuid }, { additionalProperties: false });

const FreeObject = Type.Unsafe<Record<string, unknown>>({
  type: "object",
  // Without it the response serializer would write an object with no properties as {}.
  additionalProperties: true,
});

export const PlanSchema = Type.Object(
  {
    id: Uuid,
    siteId: Uuid,
    mapId: Uuid,
    versionId: Uuid,
    robotModel: Type.String(),
    state: Type.Union([
      Type.Literal("pending"),
      Type.Literal("ok"),
      Type.Literal("ok_with_warnings"),
      Type.Literal("infeasible"),
      Type.Literal("failed"),
    ]),
    reason: Type.Union([Type.String(), Type.Null()]),
    detail: Type.Union([
      Type.Null(),
      Type.Object({ code: Type.String() }, { additionalProperties: false }),
    ]),
    request: FreeObject,
    result: Type.Union([FreeObject, Type.Null()]),
    requestedBy: Type.Object(
      { personId: Uuid, name: Type.Union([Type.String(), Type.Null()]) },
      { additionalProperties: false },
    ),
    requestedAt: Type.String({ format: "date-time" }),
    finishedAt: Type.Union([Type.String({ format: "date-time" }), Type.Null()]),
  },
  { additionalProperties: false },
);
