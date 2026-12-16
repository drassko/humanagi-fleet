/**
 * The one internal interface for live events (F-09; ADR-0011; CLAUDE.md §2
 * rule 19). Every service publishes and subscribes through a `LiveBus`; phase
 * 1 implements it with PostgreSQL LISTEN/NOTIFY (`services/api/src/db/live-pg.ts`),
 * phase 2 with the broker. `liveBusContract` (`./contract.ts`) is the suite
 * every implementation must pass.
 *
 * Guarantees:
 * - An event published inside a transaction is delivered only if that
 *   transaction commits. A phase 2 broker keeps this with an outbox table.
 * - Identical events published in one transaction may be coalesced into one
 *   delivery, as PostgreSQL does. Callers must not rely on counts.
 * - Order holds only within one transaction, or within one publisher's
 *   publishes made outside a transaction.
 * - Delivery is best-effort: `onGap` tells subscribers that events may have
 *   been lost, and they ask their clients to reload.
 */
import type { LiveEvent } from "./events.js";

/** A transaction a publish joins. `Query` in `services/api/src/db` is one. */
export interface LiveTx {
  /** Runs SQL in the transaction; returns the rows. */
  query(sql: string, params?: unknown[]): Promise<unknown[]>;
  /** Runs `fn` after the transaction commits; never if it rolls back. */
  afterCommit(fn: () => void): void;
}

export type LiveHandler = (event: LiveEvent) => void;

export interface LiveBus {
  /** Publishes an event; inside `tx`, only if `tx` commits. Throws on an invalid event. */
  publish(event: LiveEvent, tx?: LiveTx): Promise<void>;
  /** Receives every event; `onGap` fires when some may have been lost. Returns unsubscribe. */
  subscribe(handler: LiveHandler, onGap: () => void): () => void;
  close(): Promise<void>;
}

/** An event that fails the schema or the size limit. */
export class LiveEventInvalid extends Error {
  override name = "LiveEventInvalid";
}
