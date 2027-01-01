/**
 * Live events (F-09, ADR-0011): the event shape, its channels and the
 * WebSocket close codes. Browser-safe: no TypeBox and no Node modules (the
 * console imports this). The strict schema is in `./schema.ts`, server only.
 *
 * A live event carries IDs only; large data stays in tables and the console
 * fetches it over REST. The one exception is `robot.pose` (F-08 §9), which
 * carries the pose itself, so maps move without a read per position. Events
 * are best-effort: the console reloads on reconnect, and nothing durable
 * depends on an event arriving.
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
  // F-08: a robot's latest position; carries robotId, pose and ageMs (on hf_live_pose).
  "robot.pose",
  // F-11: a robot's sensor kit was attached or detached (or its robot retired); carries robotId.
  "robot.sensors.changed",
  // F-12: a robot's captures, uploads or refusals changed; carries robotId.
  "robot.captures.changed",
  // F-14a: a robot was moved to another site; published once with the old site
  // and once with the new; carries robotId.
  "robot.moved",
  // F-14a: a site's current Map or version changed (import commit, make-current).
  "site.maps.changed",
  // F-16: a route plan reached a final state (its job's result, or the sweep); carries planId.
  "site.route_plan.finished",
  // F-17a: a route, its draft, a version or a stored needs_replan answer changed; carries routeId.
  "site.route.changed",
  // F-18a: a delivery was offered to a robot (robot-link's wake-up); carries robotId.
  "robot.delivery.queued",
  // F-18a: a dispatched run's mission status or delivery moved; carries robotId and missionRunId.
  "site.run.changed",
] as const;
export type LiveEventType = (typeof LIVE_EVENT_TYPES)[number];

/** Event families, one PostgreSQL channel each (F-09, alternative A1). */
export const LIVE_FAMILIES = ["robot", "mission", "guide", "alarm", "site", "test"] as const;
export type LiveFamily = (typeof LIVE_FAMILIES)[number];

/**
 * The PostgreSQL channels: one per family, plus `pose` (F-08), which keeps the
 * high-rate `robot.pose` stream apart from the robot family, so a listener
 * that needs robot events only (robot-link) does not receive every pose.
 */
export const LIVE_CHANNELS: Readonly<Record<LiveFamily | "pose", string>> = Object.freeze({
  robot: "hf_live_robot",
  mission: "hf_live_mission",
  guide: "hf_live_guide",
  alarm: "hf_live_alarm",
  // F-14a: site-wide events (site.maps.changed).
  site: "hf_live_site",
  test: "hf_live_test",
  pose: "hf_live_pose",
});

/** Types published on a channel other than their family's (F-08). */
export const TYPE_CHANNELS: Readonly<Partial<Record<LiveEventType, string>>> = Object.freeze({
  "robot.pose": LIVE_CHANNELS.pose,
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
  /** F-16: the plan, on site.route_plan.finished events only. */
  planId?: string;
  routeId?: string;
  /** F-08: the position, on robot.pose events only. */
  pose?: LivePose;
  /** F-08: how old the position was when the robot sent it, in ms; robot.pose only. */
  ageMs?: number;
  /** ISO 8601 time the event was published. */
  at: string;
}

/** A robot's position on a `robot.pose` event: map frame (metres, radians), geographic, or unknown. */
export type LivePose =
  | { frame: "map"; x: number; y: number; heading: number; mapVersion: number; confidence: number }
  | { frame: "geo"; lat: number; lon: number; heading: number; accuracy: number }
  | { frame: "unknown" };

/** The family of an event type: the part before the first dot. */
export function familyOf(type: LiveEventType): LiveFamily {
  return type.slice(0, type.indexOf(".")) as LiveFamily;
}

/** The channel of an event type: its override, else its family's channel. */
export function channelOf(type: LiveEventType): string {
  return TYPE_CHANNELS[type] ?? LIVE_CHANNELS[familyOf(type)];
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
  const optional = (
    key: "robotId" | "missionRunId" | "alarmId" | "commandId" | "planId" | "routeId",
  ) => (isUuidString(e[key]) ? { [key]: e[key] } : {});
  const pose = clientPose(e["pose"]);
  const ageMs = e["ageMs"];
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
    ...optional("planId"),
    ...optional("routeId"),
    ...(pose ? { pose } : {}),
    ...(typeof ageMs === "number" && Number.isFinite(ageMs) && ageMs >= 0 ? { ageMs } : {}),
  };
}

const finite = (...values: unknown[]): boolean =>
  values.every((v) => typeof v === "number" && Number.isFinite(v));

/** A pose as the console accepts it, or undefined when it is not one. */
function clientPose(value: unknown): LivePose | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const p = value as Record<string, unknown>;
  if (p["frame"] === "unknown") return { frame: "unknown" };
  if (
    p["frame"] === "map" &&
    finite(p["x"], p["y"], p["heading"], p["mapVersion"], p["confidence"])
  )
    return {
      frame: "map",
      x: p["x"] as number,
      y: p["y"] as number,
      heading: p["heading"] as number,
      mapVersion: p["mapVersion"] as number,
      confidence: p["confidence"] as number,
    };
  if (p["frame"] === "geo" && finite(p["lat"], p["lon"], p["heading"], p["accuracy"]))
    return {
      frame: "geo",
      lat: p["lat"] as number,
      lon: p["lon"] as number,
      heading: p["heading"] as number,
      accuracy: p["accuracy"] as number,
    };
  return undefined;
}
