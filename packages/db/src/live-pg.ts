/**
 * The LISTEN/NOTIFY `LiveBus` (F-09, ADR-0011). It lives in the database
 * module because ADR-0037 makes this module the only one that talks to
 * PostgreSQL. Services use it only through the `LiveBus` interface
 * (`@humanagi/shared/live`); `tools/check_live_events.py` keeps NOTIFY and
 * LISTEN out of every other file.
 *
 * - One dedicated listener connection LISTENs on every family's channel. On an
 *   error it reconnects with backoff (1 s doubling to 30 s), LISTENs again and
 *   calls every subscriber's `onGap`: events may have been lost meanwhile.
 * - A publish inside a tenant transaction runs `pg_notify` on that
 *   transaction, so PostgreSQL sends it only on commit. It also checks that the
 *   event's tenant is the transaction's tenant (a second defence below the
 *   WebSocket hub's filter, CLAUDE.md §2 rule 8).
 * - A publish outside a transaction uses one persistent publisher connection,
 *   never a new connection per event.
 */
import { readFileSync } from "node:fs";
import pg from "pg";
import {
  channelOf,
  LIVE_CHANNELS,
  type LiveBus,
  type LiveEvent,
  type LiveHandler,
  type LiveTx,
} from "@humanagi/shared/live";
import { decodeLiveEvent, encodeLiveEvent } from "@humanagi/shared/live/schema";
import type { DbConnectionConfig } from "./core.js";

const MIN_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 30_000;

/** An event whose tenant is not the transaction's tenant. */
export class LiveTenantMismatch extends Error {
  override name = "LiveTenantMismatch";
}

export interface PgLiveBusOptions {
  /** A malformed notification, or a listener or publisher failure; logged by the caller. */
  onWarning?: (message: string, err?: unknown) => void;
  /** The `application_name` prefix; `-listen` and `-publish` are appended. Default `humanagi-api-live`. */
  applicationName?: string;
  /** The channels to LISTEN on; default every channel in LIVE_CHANNELS (F-08, ADR-0044). */
  channels?: readonly string[];
}

interface Subscriber {
  handler: LiveHandler;
  onGap: () => void;
}

function clientConfig(cfg: DbConnectionConfig, applicationName: string): pg.ClientConfig {
  return {
    host: cfg.host,
    port: cfg.port,
    database: cfg.database,
    user: cfg.user,
    password: cfg.password,
    application_name: applicationName,
    // The listener is idle by design: TCP keepalive turns a half-open connection
    // into an error, so the bus reconnects and reports the gap.
    keepAlive: true,
    keepAliveInitialDelayMillis: 10_000,
    ssl: {
      ca: readFileSync(cfg.caFile),
      rejectUnauthorized: true,
      servername: cfg.host,
      minVersion: "TLSv1.3",
    },
  };
}

export class PgLiveBus implements LiveBus {
  private readonly subscribers = new Set<Subscriber>();
  private listener: pg.Client | undefined;
  private publisher: Promise<pg.Client> | undefined;
  /** The client behind `publisher`, so a late failure of an older one does not clear it. */
  private publisherOwner: pg.Client | undefined;
  private reconnectTimer: NodeJS.Timeout | undefined;
  private backoffMs = MIN_BACKOFF_MS;
  private closed = false;
  private readonly listenConfig: pg.ClientConfig;
  private readonly publishConfig: pg.ClientConfig;
  private readonly warn: (message: string, err?: unknown) => void;
  private readonly channels: readonly string[];

  constructor(cfg: DbConnectionConfig, options: PgLiveBusOptions = {}) {
    const name = options.applicationName ?? "humanagi-api-live";
    this.listenConfig = clientConfig(cfg, `${name}-listen`);
    this.publishConfig = clientConfig(cfg, `${name}-publish`);
    const known: readonly string[] = Object.values(LIVE_CHANNELS);
    this.channels = options.channels ?? known;
    for (const channel of this.channels) {
      // Channel names reach a LISTEN statement: only the fixed ones are allowed.
      if (!known.includes(channel)) throw new Error(`Unknown live channel: ${channel}`);
    }
    this.warn = options.onWarning ?? (() => undefined);
  }

  /**
   * Connects the listener. Resolves once it is LISTENing, or once a failed
   * first attempt has been handed to the reconnect loop: `api` starts (and
   * reports unhealthy) while PostgreSQL is down, as before F-09.
   */
  start(): Promise<void> {
    return this.listen().catch((err: unknown) => {
      this.warn("live event listener could not connect; retrying", err);
      this.scheduleReconnect();
    });
  }

  async publish(event: LiveEvent, tx?: LiveTx): Promise<void> {
    if (this.closed) throw new Error("the live bus is closed");
    const payload = encodeLiveEvent(event);
    const channel = channelOf(event.type);
    if (tx !== undefined) {
      const rows = await tx.query(
        "SELECT pg_notify($1, $2) AS sent WHERE current_setting('app.tenant_id', true) = $3",
        [channel, payload, event.tenantId],
      );
      if (rows.length === 0) {
        throw new LiveTenantMismatch("the event's tenant is not the transaction's tenant");
      }
      return;
    }
    const client = await this.publisherClient();
    try {
      await client.query("SELECT pg_notify($1, $2)", [channel, payload]);
    } catch (err) {
      // The next publish opens a new publisher connection.
      this.dropPublisher(client);
      throw err;
    }
  }

  subscribe(handler: LiveHandler, onGap: () => void): () => void {
    const subscriber: Subscriber = { handler, onGap };
    this.subscribers.add(subscriber);
    return () => this.subscribers.delete(subscriber);
  }

  /** The listener's backend process ID (tests end it to simulate a lost listener). */
  listenerPid(): number | undefined {
    return (this.listener as (pg.Client & { processID?: number }) | undefined)?.processID;
  }

  /** The publisher's backend process ID, once it has connected (tests end it to simulate a lost publisher). */
  publisherPid(): number | undefined {
    return (this.publisherOwner as (pg.Client & { processID?: number }) | undefined)?.processID;
  }

  async close(): Promise<void> {
    this.closed = true;
    this.subscribers.clear();
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    const listener = this.listener;
    this.listener = undefined;
    const publisher = this.publisher;
    this.publisher = undefined;
    this.publisherOwner = undefined;
    await Promise.allSettled([listener?.end(), publisher?.then((c) => c.end())]);
  }

  private async listen(): Promise<void> {
    const client = new pg.Client(this.listenConfig);
    client.on("error", (err) => this.listenerLost(client, err));
    client.on("end", () => this.listenerLost(client));
    client.on("notification", (msg) => this.onNotification(msg.payload));
    await client.connect();
    try {
      for (const channel of this.channels) {
        // Channel names are fixed identifiers from LIVE_CHANNELS, never input.
        await client.query(`LISTEN ${channel}`);
      }
    } catch (err) {
      // End the connection, so a retry does not leave it open. Its handlers go
      // first: the caller schedules the retry, not the "end" event.
      client.removeAllListeners("end");
      client.removeAllListeners("error");
      client.on("error", () => undefined);
      await client.end().catch(() => undefined);
      throw err;
    }
    if (this.closed) {
      await client.end();
      return;
    }
    this.listener = client;
    this.backoffMs = MIN_BACKOFF_MS;
  }

  private listenerLost(client: pg.Client, err?: unknown): void {
    if (this.closed || (this.listener !== undefined && this.listener !== client)) return;
    if (this.listener === undefined && this.reconnectTimer !== undefined) return;
    this.listener = undefined;
    this.warn("live event listener lost; reconnecting", err);
    client.removeAllListeners("end");
    client.end().catch(() => undefined);
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (this.closed || this.reconnectTimer !== undefined) return;
    const delay = this.backoffMs;
    this.backoffMs = Math.min(this.backoffMs * 2, MAX_BACKOFF_MS);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      this.listen().then(
        () => {
          // Events published while no listener was connected are lost.
          for (const s of [...this.subscribers]) s.onGap();
        },
        (err: unknown) => {
          this.warn("live event listener could not reconnect", err);
          this.scheduleReconnect();
        },
      );
    }, delay);
  }

  private onNotification(payload: string | undefined): void {
    if (this.closed) return;
    const event = payload === undefined ? null : decodeLiveEvent(payload);
    if (event === null) {
      this.warn("dropped a malformed live event notification");
      return;
    }
    for (const s of [...this.subscribers]) {
      try {
        s.handler(event);
      } catch (err) {
        this.warn("a live event subscriber failed", err);
      }
    }
  }

  private publisherClient(): Promise<pg.Client> {
    if (this.publisher === undefined) {
      const client = new pg.Client(this.publishConfig);
      client.on("error", (err) => {
        this.warn("live event publisher connection failed", err);
        this.dropPublisher(client);
      });
      this.publisherOwner = client;
      this.publisher = client.connect().then(
        () => client,
        (err: unknown) => {
          if (this.publisherOwner === client) {
            this.publisher = undefined;
            this.publisherOwner = undefined;
          }
          throw err;
        },
      );
    }
    return this.publisher;
  }

  private dropPublisher(client: pg.Client): void {
    if (this.publisherOwner === client) {
      this.publisher = undefined;
      this.publisherOwner = undefined;
    }
    client.end().catch(() => undefined);
  }
}
