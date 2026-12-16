/**
 * The suite every `LiveBus` implementation passes (F-09). It is what proves the
 * phase 2 broker can replace LISTEN/NOTIFY without changing callers
 * (CLAUDE.md §2 rule 19, D-11). Test-only: exported as
 * `@humanagi/shared/live/contract`, never from the runtime module.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { LiveBus, LiveTx } from "./bus.js";
import { LIVE_EVENT_MAX_BYTES, type LiveEvent } from "./events.js";

export interface LiveBusHarness {
  bus: LiveBus;
  /** Runs `fn` in a transaction that commits, or rolls back when `rollback` is true. */
  inTx(fn: (tx: LiveTx) => Promise<void>, rollback?: boolean): Promise<void>;
  /** Makes the bus lose its listener, as a dropped connection would. */
  simulateGap(): Promise<void>;
  /** The tenant the harness's transactions run as. */
  tenantId: string;
  close(): Promise<void>;
}

const SITE = "5a1e0000-0000-4000-8000-000000000001";

export function liveBusContract(name: string, create: () => Promise<LiveBusHarness>): void {
  describe(`LiveBus contract: ${name}`, () => {
    let h: LiveBusHarness;
    const event = (n = 1): LiveEvent => ({
      v: 1,
      type: "test.ping",
      tenantId: h.tenantId,
      siteId: SITE,
      at: new Date(Date.UTC(2026, 11, 16, 10, 0, n)).toISOString(),
    });
    /** Collects deliveries until `count` arrive or `ms` pass. */
    const collect = (count: number, ms = 3_000) => {
      const got: LiveEvent[] = [];
      let resolve!: () => void;
      const done = new Promise<void>((r) => (resolve = r));
      const unsubscribe = h.bus.subscribe(
        (e) => {
          got.push(e);
          if (got.length >= count) resolve();
        },
        () => undefined,
      );
      const timer = setTimeout(resolve, ms);
      return {
        got,
        done: done.then(() => {
          clearTimeout(timer);
          unsubscribe();
        }),
      };
    };
    const quiet = (ms = 400) => new Promise((r) => setTimeout(r, ms));

    beforeEach(async () => {
      h = await create();
    });
    afterEach(async () => {
      await h.close();
    });

    it("delivers to every subscriber", async () => {
      const a = collect(1);
      const b = collect(1);
      await h.bus.publish(event());
      await Promise.all([a.done, b.done]);
      expect(a.got).toEqual([event()]);
      expect(b.got).toEqual([event()]);
    });

    it("stops delivering after unsubscribe", async () => {
      const got: LiveEvent[] = [];
      const unsubscribe = h.bus.subscribe(
        (e) => got.push(e),
        () => undefined,
      );
      unsubscribe();
      await h.bus.publish(event());
      await quiet();
      expect(got).toEqual([]);
    });

    it("round-trips every field", async () => {
      const full: LiveEvent = {
        ...event(),
        robotId: "5a1e0000-0000-4000-8000-000000000002",
        missionRunId: "5a1e0000-0000-4000-8000-000000000003",
        alarmId: "5a1e0000-0000-4000-8000-000000000004",
      };
      const c = collect(1);
      await h.bus.publish(full);
      await c.done;
      expect(c.got).toEqual([full]);
    });

    it("refuses malformed and oversize events", async () => {
      await expect(h.bus.publish({ ...event(), tenantId: "not-a-uuid" })).rejects.toThrow();
      await expect(
        h.bus.publish({ ...event(), type: "nope" as LiveEvent["type"] }),
      ).rejects.toThrow();
      const big = { ...event(), at: "x".repeat(LIVE_EVENT_MAX_BYTES) };
      await expect(h.bus.publish(big)).rejects.toThrow();
    });

    it("keeps the order of one publisher's events", async () => {
      const c = collect(5);
      for (let n = 1; n <= 5; n += 1) await h.bus.publish(event(n));
      await c.done;
      expect(c.got.map((e) => e.at)).toEqual([1, 2, 3, 4, 5].map((n) => event(n).at));
    });

    it("refuses to publish after close, and delivers nothing", async () => {
      const got: LiveEvent[] = [];
      h.bus.subscribe(
        (e) => got.push(e),
        () => undefined,
      );
      await h.bus.close();
      await expect(h.bus.publish(event())).rejects.toThrow();
      await quiet();
      expect(got).toEqual([]);
    });

    it("keeps delivering to other subscribers when one throws", async () => {
      h.bus.subscribe(
        () => {
          throw new Error("subscriber failed (test)");
        },
        () => undefined,
      );
      const c = collect(1);
      await h.bus.publish(event());
      await c.done;
      expect(c.got).toEqual([event()]);
    });

    it("calls onGap when its listener is lost", async () => {
      let gaps = 0;
      h.bus.subscribe(
        () => undefined,
        () => (gaps += 1),
      );
      await h.simulateGap();
      const end = Date.now() + 10_000;
      while (gaps === 0 && Date.now() < end) await quiet(50);
      expect(gaps).toBeGreaterThan(0);
    });

    it("delivers an event published in a transaction only after it commits", async () => {
      const c = collect(1);
      await h.inTx(async (tx) => {
        await h.bus.publish(event(1), tx);
        await quiet(100);
        expect(c.got).toEqual([]);
      });
      await c.done;
      expect(c.got).toEqual([event(1)]);
    });

    it("never delivers an event published in a transaction that rolls back", async () => {
      const got: LiveEvent[] = [];
      h.bus.subscribe(
        (e) => got.push(e),
        () => undefined,
      );
      await h.inTx(async (tx) => {
        await h.bus.publish(event(1), tx);
      }, true);
      await quiet();
      expect(got).toEqual([]);
    });

    it("delivers identical events in one transaction at most once", async () => {
      const got: LiveEvent[] = [];
      h.bus.subscribe(
        (e) => got.push(e),
        () => undefined,
      );
      await h.inTx(async (tx) => {
        await h.bus.publish(event(1), tx);
        await h.bus.publish(event(1), tx);
      });
      await quiet();
      expect(got).toEqual([event(1)]);
    });
  });
}
