/**
 * The in-memory `LiveBus` (F-09): one process, used by tests and as
 * `buildServer`'s default. It keeps the interface's guarantees: delivery after
 * the current task, or after the transaction commits, with identical events in
 * one transaction coalesced, as PostgreSQL does.
 */
import type { LiveBus, LiveHandler, LiveTx } from "./bus.js";
import { LiveEventInvalid } from "./bus.js";
import { LIVE_EVENT_MAX_BYTES, parseLiveEventClient, type LiveEvent } from "./events.js";

interface Subscriber {
  handler: LiveHandler;
  onGap: () => void;
}

/** Checks an event the way the schema would, without TypeBox (browser-safe). */
export function checkLiveEvent(event: LiveEvent): string {
  const payload = JSON.stringify(event);
  const parsed = parseLiveEventClient(JSON.parse(payload));
  if (parsed === null || parsed.type !== event.type) throw new LiveEventInvalid("not a live event");
  if (new TextEncoder().encode(payload).length > LIVE_EVENT_MAX_BYTES) {
    throw new LiveEventInvalid(`live event over ${LIVE_EVENT_MAX_BYTES} bytes`);
  }
  return payload;
}

export class MemoryLiveBus implements LiveBus {
  private subscribers = new Set<Subscriber>();
  private pending = new WeakMap<LiveTx, Set<string>>();
  private closed = false;

  /**
   * @param validate checks an event and returns its encoded payload; the server
   *   passes the strict schema's encoder, the default is the lenient check.
   */
  constructor(
    private readonly validate: (event: LiveEvent) => string = checkLiveEvent,
    private readonly onSubscriberError: (err: unknown) => void = () => undefined,
  ) {}

  publish(event: LiveEvent, tx?: LiveTx): Promise<void> {
    if (this.closed) return Promise.reject(new Error("the live bus is closed"));
    let payload: string;
    try {
      payload = this.validate(event);
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new LiveEventInvalid(String(error)));
    }
    if (tx === undefined) {
      queueMicrotask(() => this.deliver(payload));
      return Promise.resolve();
    }
    let queued = this.pending.get(tx);
    if (queued === undefined) {
      const fresh = new Set<string>();
      this.pending.set(tx, fresh);
      queued = fresh;
      tx.afterCommit(() => {
        for (const p of fresh) this.deliver(p);
      });
    }
    queued.add(payload); // a Set: identical payloads in one transaction coalesce
    return Promise.resolve();
  }

  subscribe(handler: LiveHandler, onGap: () => void): () => void {
    const subscriber: Subscriber = { handler, onGap };
    this.subscribers.add(subscriber);
    return () => this.subscribers.delete(subscriber);
  }

  /** Tells subscribers that events may have been lost, as a listener reconnect would. */
  simulateGap(): Promise<void> {
    for (const s of [...this.subscribers]) s.onGap();
    return Promise.resolve();
  }

  close(): Promise<void> {
    this.closed = true;
    this.subscribers.clear();
    return Promise.resolve();
  }

  private deliver(payload: string): void {
    if (this.closed) return;
    const event = JSON.parse(payload) as LiveEvent;
    for (const s of [...this.subscribers]) {
      // One failing subscriber must not stop the others, as in the pg bus.
      try {
        s.handler(event);
      } catch (err) {
        this.onSubscriberError(err);
      }
    }
  }
}
