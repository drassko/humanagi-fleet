// Synthetic test support: a fake live client for component tests (F-10).
/**
 * Records the sites pages watch and lets a test drive the client: report a
 * status, deliver an event through the registry, or reload a site, as the
 * real LiveClient would. No socket is opened.
 */
import type { LiveClientOptions } from "../shell/live";
import type { CreateLiveClient, LiveClientLike } from "../shell/LiveProvider";

export class FakeLiveClient implements LiveClientLike {
  readonly watched = new Map<string, number>();
  started = false;
  stopped = false;

  constructor(readonly options: LiveClientOptions) {}

  start(): void {
    this.started = true;
  }
  stop(): void {
    this.stopped = true;
  }
  watch(site: string): () => void {
    this.watched.set(site, (this.watched.get(site) ?? 0) + 1);
    return () => {
      const n = (this.watched.get(site) ?? 1) - 1;
      if (n > 0) this.watched.set(site, n);
      else this.watched.delete(site);
    };
  }

  status(status: "live" | "paused"): void {
    this.options.onStatus?.(status);
  }
  siteReloaded(site: string | null): void {
    this.options.onSiteReload?.(site);
  }
  /** Delivers an event as the client does: the registry's keys are invalidated. */
  event(event: { type: string; siteId: string; robotId?: string; commandId?: string }): void {
    const full = {
      v: 1 as const,
      tenantId: "7e000000-0000-4000-8000-000000000001",
      at: new Date().toISOString(),
      ...event,
    };
    for (const key of this.options.registry?.[event.type]?.(full) ?? []) {
      void this.options.queryClient.invalidateQueries({ queryKey: key });
    }
  }
}

/** A factory that keeps every client it made; the last is the live one. */
export function fakeLive(): {
  create: CreateLiveClient;
  clients: FakeLiveClient[];
  last(): FakeLiveClient;
} {
  const clients: FakeLiveClient[] = [];
  return {
    clients,
    create: (options) => {
      const c = new FakeLiveClient(options);
      clients.push(c);
      return c;
    },
    last() {
      const c = clients[clients.length - 1];
      if (c === undefined) throw new Error("no live client was created");
      return c;
    },
  };
}
