/**
 * Robot events (F-46; design docs/designs/F-46-robot-event-recording.md): what
 * robot-link stores of the Event messages robots send, in app.robot_events.
 *
 * Each robot's events are written one at a time, in arrival order, in their own
 * chain: event writes never wait on presence or command writes, and a failure
 * never touches them or closes the stream (Goal 5). A copy of an event already
 * stored is found by the insert itself and not stored again (Technical Plan
 * §4). Events robot-link may have lost (after its start, a failed write, or an
 * event dropped for an invalid event_id) put `gap_before` on the robot's next
 * stored event (Technical Plan §5). Events are not published live (F-08 R9).
 */
import { eventTypeToJSON, type Event, type EventType } from "@humanagi/proto";
import { DbError, recordEvent, type CoreDb, type EventRow } from "@humanagi/db";
import type { Logger } from "@humanagi/shared";
import { cutUtf8, type PresenceTarget } from "./presence.js";
import type { Stats } from "./stats.js";

/** Byte limits of robot-written event text: the protocol's (events.proto), and the table's checks. */
export const EVENT_LIMITS = {
  eventId: 64,
  runId: 64,
  nodeName: 256,
  captureId: 64,
  reason: 256,
} as const;

/**
 * Ages above this are not expected: the agent limits a journalled status's age
 * to 7 days, and the shim ages an event by its status (Technical Plan §3). Such
 * an event is stored and logged; a copy of it may escape the 8-day lookup.
 */
export const OLD_AGE_MS = 7 * 24 * 3600 * 1000;

/**
 * The stored name of an event type: the protocol name without its prefix, in
 * lower case ("waypoint_reached"); "unspecified" for 0; "unrecognized" for a
 * number this robot-link does not know (a robot newer than robot-link).
 */
export function eventTypeName(type: EventType): string {
  const name = eventTypeToJSON(type);
  if (name === "UNRECOGNIZED") return "unrecognized";
  return name.replace(/^EVENT_TYPE_/, "").toLowerCase();
}

const byteLength = (text: string): number => Buffer.byteLength(text, "utf8");

/**
 * The row for an event, without its gap mark (Technical Plan §2, §3); null when
 * its event_id is empty or over 64 bytes, which is never cut, because a cut ID
 * could match another event.
 */
export function eventRow(
  target: PresenceTarget,
  event: Event,
  receivedAt: Date,
  seq: bigint,
): Omit<EventRow, "gapBefore"> | null {
  if (event.eventId === "" || byteLength(event.eventId) > EVENT_LIMITS.eventId) return null;
  return {
    robotId: target.robotId,
    siteId: target.siteId,
    time: event.fromPreviousBoot ? receivedAt : new Date(receivedAt.getTime() - event.ageMs),
    receivedAt,
    receivedSeq: seq,
    fromPreviousBoot: event.fromPreviousBoot,
    eventId: event.eventId,
    type: eventTypeName(event.type),
    runId: cutUtf8(event.runId, EVENT_LIMITS.runId),
    nodeId: event.nodeId === -1 ? null : event.nodeId,
    nodeName: cutUtf8(event.nodeName, EVENT_LIMITS.nodeName),
    captureId: cutUtf8(event.captureId, EVENT_LIMITS.captureId),
    reason: cutUtf8(event.reason, EVENT_LIMITS.reason),
  };
}

export interface EventSink {
  /** An event arrived on `target`'s stream at `receivedAt`, in the Envelope numbered `seq`. */
  received(target: PresenceTarget, event: Event, receivedAt: Date, seq: bigint): void;
}

export class DbEvents implements EventSink {
  /** Each robot's latest write, which the next one waits for. */
  private readonly pending = new Map<string, Promise<void>>();
  /**
   * The robots with a stored row since this process started, or since their
   * last failed write or invalid event. A robot not in it has a gap due: its
   * next stored event carries gap_before (Technical Plan §5). Only an inserted
   * row adds a robot; a copy found does not.
   */
  private readonly recorded = new Set<string>();
  /** `robotId:<type number>` keys already logged as unrecognized, for the life of the process. */
  private readonly loggedTypes = new Set<string>();

  constructor(
    private readonly core: CoreDb,
    private readonly stats: Stats,
    private readonly log: Pick<Logger, "info" | "warn">,
  ) {}

  received(target: PresenceTarget, event: Event, receivedAt: Date, seq: bigint): void {
    const ids = { robot_id: target.robotId, tenant_id: target.tenantId };
    const row = eventRow(target, event, receivedAt, seq);
    if (row === null) {
      // In the chain, after the robot's earlier writes, which would otherwise
      // mark it recorded again when they finish.
      this.enqueue(target.robotId, () => {
        this.recorded.delete(target.robotId);
        return Promise.resolve();
      });
      this.stats.inc("events_invalid");
      this.log.warn(
        { event: "robot_link.event.invalid", ...ids, event_id_bytes: byteLength(event.eventId) },
        "event with an invalid event_id not stored",
      );
      return;
    }
    if (row.type === "unrecognized") {
      const key = `${target.robotId}:${event.type}`;
      if (!this.loggedTypes.has(key)) {
        this.loggedTypes.add(key);
        this.log.info(
          { event: "robot_link.event.unrecognized", ...ids, type_number: event.type },
          "event of an unknown type stored as unrecognized",
        );
      }
    }
    if (!event.fromPreviousBoot && event.ageMs > OLD_AGE_MS) {
      this.log.warn(
        { event: "robot_link.event.old", ...ids, type: row.type, age_ms: event.ageMs },
        "event older than the agent's age limit",
      );
    }
    this.write(target, row);
  }

  /** Resolves when every robot's pending writes have finished (the graceful stop). */
  async drain(): Promise<void> {
    while (this.pending.size > 0) await Promise.allSettled([...this.pending.values()]);
  }

  /** Writes one event, in the robot's chain. */
  private write(target: PresenceTarget, row: Omit<EventRow, "gapBefore">): void {
    const robotId = target.robotId;
    this.enqueue(robotId, async () => {
      const gapBefore = !this.recorded.has(robotId);
      let result: "inserted" | "duplicate";
      try {
        result = await recordEvent(
          this.core,
          target.tenantId,
          { ...row, gapBefore },
          { requestId: `robot-link:${target.connectionId}` },
        );
      } catch (err) {
        this.recorded.delete(robotId);
        this.stats.inc("events_dropped");
        // Never `err` itself: a check violation's detail holds the row, robot text included.
        this.log.warn(
          {
            event: "robot_link.event.dropped",
            robot_id: robotId,
            tenant_id: target.tenantId,
            type: row.type,
            code: err instanceof DbError ? err.code : undefined,
          },
          "event not stored",
        );
        return;
      }
      if (result === "duplicate") {
        this.stats.inc("events_duplicate");
        return;
      }
      this.recorded.add(robotId);
      this.stats.inc("events_written");
      if (gapBefore) this.stats.inc("events_gap");
    });
  }

  /**
   * Runs `step` after the robot's previous one, so its events are handled in
   * arrival order and two copies of an event are never checked at once. The
   * chain is not capped, as DbPresence's is not: it grows only while the
   * database fails, at the live event rate (Technical Plan §6).
   */
  private enqueue(robotId: string, step: () => Promise<void>): void {
    const previous = this.pending.get(robotId) ?? Promise.resolve();
    const next = previous.then(step);
    this.pending.set(robotId, next);
    // Drop the chain once it is idle, so the map holds only robots with writes in flight.
    void next.then(() => {
      if (this.pending.get(robotId) === next) this.pending.delete(robotId);
    });
  }
}
