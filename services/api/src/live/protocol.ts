/**
 * The messages of `GET /v1/live` (F-09). Client to server: subscribe and
 * unsubscribe a site; F-14a adds asking for a subscribed site's positions
 * (`positions`, optionally for listed robots) and stopping them
 * (`positions-off`). Server to client: control messages and the live events
 * themselves; `ready` lists the features this api offers, so a newer console
 * never sends an older api a message it does not know (ADR-0011, F-14a
 * amendment). The close codes are `LIVE_CLOSE` in `@humanagi/shared/live`.
 */
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";

const Uuid = Type.String({ format: "uuid" });

/** The most robots one `positions` request may list; more, and the console asks for all. */
export const MAX_POSITION_ROBOTS = 50;

export const ClientMessageSchema = Type.Union([
  Type.Object({ op: Type.Literal("subscribe"), site: Uuid }, { additionalProperties: false }),
  Type.Object({ op: Type.Literal("unsubscribe"), site: Uuid }, { additionalProperties: false }),
  Type.Object(
    {
      op: Type.Literal("positions"),
      site: Uuid,
      robots: Type.Optional(
        Type.Array(Uuid, { minItems: 1, maxItems: MAX_POSITION_ROBOTS, uniqueItems: true }),
      ),
    },
    { additionalProperties: false },
  ),
  Type.Object({ op: Type.Literal("positions-off"), site: Uuid }, { additionalProperties: false }),
]);
export type ClientMessage = Static<typeof ClientMessageSchema>;

/** Parses one client message; `null` when it is not valid JSON or fails the schema. */
export function parseClientMessage(data: string): ClientMessage | null {
  let value: unknown;
  try {
    value = JSON.parse(data);
  } catch {
    return null;
  }
  return Value.Check(ClientMessageSchema, value) ? value : null;
}

/** What this api offers beyond F-09's protocol (F-14a). */
export const LIVE_FEATURES = ["positions"] as const;

export type ServerMessage =
  | { type: "ready"; features: readonly string[] }
  | { type: "positions"; site: string }
  | { type: "positions-refused"; site: string; reason: "not-subscribed" }
  | { type: "subscribed"; site: string }
  | { type: "refused"; site: string; reason: "forbidden" | "limit" | "cancelled" }
  | { type: "revoked"; site: string }
  | { type: "resync" };
