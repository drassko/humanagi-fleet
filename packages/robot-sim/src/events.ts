// The robot's event buffer (R9): events survive outages and reboots for 24 h
// and are replayed oldest first after MissionInventory.
//
// Events have no acknowledgement, so the robot cannot know which ones arrived.
// It marks an event sent when it writes it, and on losing the connection it
// un-marks the events written in the last `replayWindowMs` (they may have been
// lost in a stalled link). The platform deduplicates on event_id.
import type { Event } from "@humanagi/proto";

export const RETENTION_MS = 24 * 3600 * 1000;
export const REPLAY_WINDOW_MS = 30_000;

export interface BufferedEvent {
  event: Omit<Event, "ageMs" | "fromPreviousBoot">;
  createdAt: number;
  boot: number;
  sentAt: number | undefined;
}

export class EventBuffer {
  private events: BufferedEvent[] = [];

  constructor(
    private readonly now: () => number,
    private readonly replayWindowMs = REPLAY_WINDOW_MS,
  ) {}

  add(event: BufferedEvent["event"], boot: number): BufferedEvent {
    const buffered: BufferedEvent = { event, createdAt: this.now(), boot, sentAt: undefined };
    this.events.push(buffered);
    return buffered;
  }

  markSent(buffered: BufferedEvent): void {
    buffered.sentAt = this.now();
  }

  /** The connection was lost: events written shortly before may not have arrived. */
  connectionLost(): void {
    const since = this.now() - this.replayWindowMs;
    for (const e of this.events)
      if (e.sentAt !== undefined && e.sentAt >= since) e.sentAt = undefined;
  }

  /** Unsent events within the retention period, oldest first. */
  pending(): BufferedEvent[] {
    const since = this.now() - RETENTION_MS;
    this.events = this.events.filter((e) => e.createdAt >= since);
    return this.events.filter((e) => e.sentAt === undefined);
  }

  /** The wire form: age on the monotonic clock, or 0 and from_previous_boot after a reboot. */
  toWire(buffered: BufferedEvent, boot: number): Event {
    const previous = buffered.boot !== boot;
    return {
      ...buffered.event,
      ageMs: previous ? 0 : Math.max(0, Math.round(this.now() - buffered.createdAt)),
      fromPreviousBoot: previous,
    };
  }
}
