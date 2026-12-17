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
import { LIVE_CHANNELS, LIVE_EVENT_MAX_BYTES, type LiveEvent } from "./events.js";

const Uuid = Type.String({ format: "uuid" });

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
    ]),
    tenantId: Uuid,
    siteId: Uuid,
    robotId: Type.Optional(Uuid),
    missionRunId: Type.Optional(Uuid),
    alarmId: Type.Optional(Uuid),
    commandId: Type.Optional(Uuid),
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
      "Generated from packages/shared/src/live/schema.ts; do not edit. A live event carries IDs only and at most " +
      `${LIVE_EVENT_MAX_BYTES} bytes of JSON. Publish it on the channel of its family (the part of type before the first dot).`,
    maxBytes: LIVE_EVENT_MAX_BYTES,
    channels: LIVE_CHANNELS,
    ...schema,
  };
}
