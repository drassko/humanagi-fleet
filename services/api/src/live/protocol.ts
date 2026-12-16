/**
 * The messages of `GET /v1/live` (F-09). Client to server: subscribe and
 * unsubscribe a site. Server to client: control messages and the live events
 * themselves. The close codes are `LIVE_CLOSE` in `@humanagi/shared/live`.
 */
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";

const Uuid = Type.String({ format: "uuid" });

export const ClientMessageSchema = Type.Union([
  Type.Object({ op: Type.Literal("subscribe"), site: Uuid }, { additionalProperties: false }),
  Type.Object({ op: Type.Literal("unsubscribe"), site: Uuid }, { additionalProperties: false }),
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

export type ServerMessage =
  | { type: "ready" }
  | { type: "subscribed"; site: string }
  | { type: "refused"; site: string; reason: "forbidden" | "limit" | "cancelled" }
  | { type: "revoked"; site: string }
  | { type: "resync" };
