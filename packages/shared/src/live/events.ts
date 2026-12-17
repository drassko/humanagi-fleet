/**
 * Live events (F-09, ADR-0011): the event shape, its channels and the
 * WebSocket close codes. Browser-safe: no TypeBox and no Node modules (the
 * console imports this). The strict schema is in `./schema.ts`, server only.
 *
 * A live event carries IDs only; large data stays in tables and the console
 * fetches it over REST. Events are best-effort: the console reloads on
 * reconnect, and nothing durable depends on an event arriving.
 */

/** Every event type. Later items add types; existing ones never change meaning. */
export const LIVE_EVENT_TYPES = [
  "test.ping",
  // F-07: a robot's current certificate changed (issued, revoked, retired); carries robotId.
  "robot.certificate.changed",
  // F-08: a robot's presence or state changed (connected, activity, run, error, battery, link); carries robotId.
  "robot.state",
  // F-08: a command was queued for a robot (robot-link's wake-up), and a
  // command's state moved; both carry robotId and commandId.
  "robot.command.queued",
  "robot.command.changed",
] as const;
export type LiveEventType = (typeof LIVE_EVENT_TYPES)[number];

/** Event families, one PostgreSQL channel each (F-09, alternative A1). */
export const LIVE_FAMILIES = ["robot", "mission", "guide", "alarm", "test"] as const;
export type LiveFamily = (typeof LIVE_FAMILIES)[number];

export const LIVE_CHANNELS: Readonly<Record<LiveFamily, string>> = Object.freeze({
  robot: "hf_live_robot",
  mission: "hf_live_mission",
  guide: "hf_live_guide",
  alarm: "hf_live_alarm",
  test: "hf_live_test",
});

/** The encoded size limit; PostgreSQL's NOTIFY allows 8,000 bytes. */
export const LIVE_EVENT_MAX_BYTES = 1024;

export interface LiveEvent {
  v: 1;
  type: LiveEventType;
  tenantId: string;
  siteId: string;
  robotId?: string;
  missionRunId?: string;
  alarmId?: string;
  /** F-08: the command, on robot.command.* events only. */
  commandId?: string;
  /** ISO 8601 time the event was published. */
  at: string;
}

/** The family of an event type: the part before the first dot. */
export function familyOf(type: LiveEventType): LiveFamily {
  return type.slice(0, type.indexOf(".")) as LiveFamily;
}

export function channelOf(type: LiveEventType): string {
  return LIVE_CHANNELS[familyOf(type)];
}

/** WebSocket close codes of `GET /v1/live` (F-09). */
export const LIVE_CLOSE = Object.freeze({
  /** Server shutting down (standard). */
  goingAway: 1001,
  /** The server failed (standard); the client reconnects with backoff. */
  serverError: 1011,
  /** The client cannot keep up; it reconnects and reloads. */
  tooSlow: 4008,
  /** A malformed client message, or too many queued subscribe messages. */
  badMessage: 4400,
  /** No session, or the session ended. */
  unauthenticated: 4401,
  /** Not a tenant session. */
  wrongAuthority: 4403,
  /** The tab's context does not match the session (another sign-in happened). */
  sessionChanged: 4409,
  /** Too many sockets for this session. */
  tooManySockets: 4429,
});

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Whether a value is a UUID string. */
export function isUuidString(value: unknown): value is string {
  return typeof value === "string" && UUID.test(value);
}

/**
 * Lenient parsing for the console: returns the event, or `null` for anything
 * that is not one. An unknown type is kept as unknown (later server versions
 * add types); the caller decides what to do with it. Never throws.
 */
export function parseLiveEventClient(
  value: unknown,
): (Omit<LiveEvent, "type"> & { type: string }) | null {
  if (typeof value !== "object" || value === null) return null;
  const e = value as Record<string, unknown>;
  if (e["v"] !== 1 || typeof e["type"] !== "string" || !e["type"].includes(".")) return null;
  if (!isUuidString(e["tenantId"]) || !isUuidString(e["siteId"]) || typeof e["at"] !== "string")
    return null;
  const optional = (key: "robotId" | "missionRunId" | "alarmId" | "commandId") =>
    isUuidString(e[key]) ? { [key]: e[key] } : {};
  return {
    v: 1,
    type: e["type"],
    tenantId: e["tenantId"],
    siteId: e["siteId"],
    at: e["at"],
    ...optional("robotId"),
    ...optional("missionRunId"),
    ...optional("alarmId"),
    ...optional("commandId"),
  };
}
