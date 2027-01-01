/**
 * The strict live-event schema (F-09). Server only: the console never imports
 * this module (lint and the console's build enforce it); it uses the lenient
 * `parseLiveEventClient` from `@humanagi/shared/live`.
 *
 * `live-event.schema.json` beside this file is generated from it, for
 * publishers in other languages (Python workers, F-20 onward).
 */
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { LiveEventInvalid } from "./bus.js";
import { LIVE_CHANNELS, LIVE_EVENT_MAX_BYTES, TYPE_CHANNELS, type LiveEvent } from "./events.js";

const Uuid = Type.String({ format: "uuid" });
const Closed = { additionalProperties: false } as const;

/** F-08: the position on a robot.pose event. */
const PoseSchema = Type.Union([
  Type.Object(
    {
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
      frame: Type.Literal("geo"),
      lat: Type.Number({ minimum: -90, maximum: 90 }),
      lon: Type.Number({ minimum: -180, maximum: 180 }),
      heading: Type.Number(),
      accuracy: Type.Number({ minimum: 0 }),
    },
    Closed,
  ),
  Type.Object({ frame: Type.Literal("unknown") }, Closed),
]);

export const LiveEventSchema = Type.Object(
  {
    v: Type.Literal(1),
    // Written out so TypeBox infers the union; a test checks it matches LIVE_EVENT_TYPES.
    type: Type.Union([
      Type.Literal("test.ping"),
      Type.Literal("robot.certificate.changed"),
      Type.Literal("robot.state"),
      Type.Literal("robot.command.queued"),
      Type.Literal("robot.command.changed"),
      Type.Literal("robot.pose"),
      Type.Literal("robot.sensors.changed"),
      Type.Literal("robot.captures.changed"),
      Type.Literal("robot.moved"),
      Type.Literal("site.maps.changed"),
      Type.Literal("site.route_plan.finished"),
      Type.Literal("site.route.changed"),
      Type.Literal("robot.delivery.queued"),
      Type.Literal("site.run.changed"),
    ]),
    tenantId: Uuid,
    siteId: Uuid,
    robotId: Type.Optional(Uuid),
    missionRunId: Type.Optional(Uuid),
    alarmId: Type.Optional(Uuid),
    commandId: Type.Optional(Uuid),
    planId: Type.Optional(Uuid),
    routeId: Type.Optional(Uuid),
    pose: Type.Optional(PoseSchema),
    ageMs: Type.Optional(Type.Integer({ minimum: 0, maximum: 4_294_967_295 })),
    at: Type.String({ format: "date-time" }),
  },
  {
    additionalProperties: false,
    $id: "https://humanagi.io/schemas/live/v1/live-event.schema.json",
  },
);

// The schema and the hand-written type must stay the same shape.
type SchemaEvent = Static<typeof LiveEventSchema>;
const sameShape: [SchemaEvent] extends [LiveEvent]
  ? [LiveEvent] extends [SchemaEvent]
    ? true
    : false
  : false = true;
void sameShape;

/** Validates an event and returns its JSON payload; throws LiveEventInvalid. */
export function encodeLiveEvent(event: LiveEvent): string {
  if (!Value.Check(LiveEventSchema, event))
    throw new LiveEventInvalid("event does not match the live-event schema");
  if (event.commandId !== undefined && !event.type.startsWith("robot.command."))
    throw new LiveEventInvalid("commandId is for robot.command.* events only");
  if (event.planId !== undefined && event.type !== "site.route_plan.finished")
    throw new LiveEventInvalid("planId is for site.route_plan.finished events only");
  if (event.routeId !== undefined && event.type !== "site.route.changed")
    throw new LiveEventInvalid("routeId is for site.route.changed events only");
  if (event.type === "site.route.changed" && event.routeId === undefined)
    throw new LiveEventInvalid("site.route.changed needs routeId");
  const isPose = event.type === "robot.pose";
  if (!isPose && (event.pose !== undefined || event.ageMs !== undefined))
    throw new LiveEventInvalid("pose and ageMs are for robot.pose events only");
  if (isPose && (event.pose === undefined || event.robotId === undefined))
    throw new LiveEventInvalid("robot.pose needs robotId and pose");
  if (event.type === "robot.sensors.changed" && event.robotId === undefined)
    throw new LiveEventInvalid("robot.sensors.changed needs robotId");
  if (event.type === "robot.captures.changed" && event.robotId === undefined)
    throw new LiveEventInvalid("robot.captures.changed needs robotId");
  if (event.type === "robot.moved" && event.robotId === undefined)
    throw new LiveEventInvalid("robot.moved needs robotId");
  if (event.type === "robot.delivery.queued" && event.robotId === undefined)
    throw new LiveEventInvalid("robot.delivery.queued needs robotId");
  if (
    event.type === "site.run.changed" &&
    (event.robotId === undefined || event.missionRunId === undefined)
  )
    throw new LiveEventInvalid("site.run.changed needs robotId and missionRunId");
  const payload = JSON.stringify(event);
  if (Buffer.byteLength(payload) > LIVE_EVENT_MAX_BYTES) {
    throw new LiveEventInvalid(`live event over ${LIVE_EVENT_MAX_BYTES} bytes`);
  }
  return payload;
}

/** Parses a payload; `null` when malformed, oversize or not a live event. Never throws. */
export function decodeLiveEvent(payload: string): LiveEvent | null {
  if (Buffer.byteLength(payload) > LIVE_EVENT_MAX_BYTES) return null;
  let value: unknown;
  try {
    value = JSON.parse(payload);
  } catch {
    return null;
  }
  return Value.Check(LiveEventSchema, value) ? value : null;
}

/** The committed wire contract: the JSON Schema plus the channel of each family. */
export function liveWireContract(): object {
  const schema = JSON.parse(JSON.stringify(LiveEventSchema)) as object;
  return {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    title: "humanagi live event v1 (F-09)",
    description:
      "Generated from packages/shared/src/live/schema.ts; do not edit. A live event carries IDs only (robot.pose also " +
      `carries the pose) and at most ${LIVE_EVENT_MAX_BYTES} bytes of JSON. Publish it on the channel in typeChannels ` +
      "for its type, else on the channel of its family (the part of type before the first dot).",
    maxBytes: LIVE_EVENT_MAX_BYTES,
    channels: LIVE_CHANNELS,
    typeChannels: TYPE_CHANNELS,
    ...schema,
  };
}
