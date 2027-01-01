import { describe, expect, it, vi } from "vitest";
import { DeliveryOffer, DeliveryRejectReason, DeliveryState } from "@humanagi/proto";
import type { DueDelivery, Query } from "@humanagi/db";
import { createLogger } from "@humanagi/shared";
import type { Connection } from "./connection.js";
import { DeliveryPath } from "./delivery.js";
import type { DeliveryOutcome, DispatchRepo, OpenDelivery } from "./repo.js";
import { Stats } from "./stats.js";

// Synthetic IDs and bytes (fixture policy: no physics involved).
const T = "00000000-0000-4000-8000-0000000000a1";
const R = "00000000-0000-4000-8000-0000000000b1";
const S = "5e000000-0000-4000-8000-000000000001";
const RUN = "4d3c2b1a-0f9e-4d8c-8b7a-6f5e4d3c2b1a";
const D1 = "d0000000-0000-4000-8000-000000000001";
const NOW = Date.parse("2027-01-01T10:00:00Z");

const log = createLogger("t");
log.level = "silent";

const offerBytes = (): Buffer =>
  Buffer.from(
    DeliveryOffer.encode({
      manifest: new Uint8Array([1, 2]),
      signature: new Uint8Array(64),
      keyId: "0123456789abcdef",
    }).finish(),
  );

function setup(
  o: { open?: OpenDelivery[]; due?: DueDelivery[]; deliveries?: boolean; answered?: boolean } = {},
) {
  const sent: { deliveryOffer?: unknown }[] = [];
  const conn = {
    id: "conn-1",
    ready: true,
    isOpen: true,
    deliveries: o.deliveries ?? true,
    identity: { tenantId: T, robotId: R },
    sentDeliveries: new Set<string>(),
    log,
    send: (b: { deliveryOffer?: unknown }) => void sent.push(b),
  } as unknown as Connection;
  const answers: { deliveryId: string; outcome: DeliveryOutcome }[] = [];
  const published: unknown[] = [];
  const repo = {
    openDeliveries: vi.fn(() => Promise.resolve(o.open ?? [])),
    answerDelivery: vi.fn(
      async (
        _t: string,
        _r: string,
        deliveryId: string,
        outcome: DeliveryOutcome,
        _req: string,
        also?: (
          q: Query,
          a: { deliveryId: string; runId: string; siteId: string },
        ) => Promise<void>,
      ) => {
        if (o.answered === false) return undefined;
        answers.push({ deliveryId, outcome });
        const a = {
          deliveryId,
          runId: RUN,
          siteId: S,
          ...(outcome.state === "written" ? { commandId: "c1" } : {}),
        };
        await also?.({} as Query, a);
        return a;
      },
    ),
  } as unknown as DispatchRepo;
  const wakeCommands = vi.fn();
  const path = new DeliveryPath({
    repo,
    bus: { publish: vi.fn((e: unknown) => (published.push(e), Promise.resolve())) } as never,
    stats: new Stats(),
    log,
    connection: () => conn,
    due: vi.fn(() => Promise.resolve(o.due ?? [])),
    wakeCommands,
    now: () => NOW,
  });
  return { path, conn, sent, answers, published, wakeCommands, repo };
}

const open = (id = D1): OpenDelivery => ({
  deliveryId: id,
  runId: RUN,
  siteId: S,
  offer: offerBytes(),
  deadline: new Date(NOW + 60_000),
});

describe("the delivery path (F-18a §5)", () => {
  it("offers an open delivery once per stream", async () => {
    const h = setup({ open: [open()] });
    await h.path.wake(T, R);
    await h.path.wake(T, R);
    expect(h.sent).toHaveLength(1);
    expect(DeliveryOffer.toJSON(h.sent[0]?.deliveryOffer as DeliveryOffer)).toMatchObject({
      keyId: "0123456789abcdef",
    });
  });

  it("offers nothing to a robot without the delivery feature", async () => {
    const h = setup({ open: [open()], deliveries: false });
    await h.path.wake(T, R);
    expect(h.sent).toEqual([]);
  });

  it("writes WRITTEN, wakes the command path and publishes the run's change", async () => {
    const h = setup();
    await h.path.answer(h.conn, {
      deliveryId: D1,
      state: DeliveryState.DELIVERY_STATE_WRITTEN,
      rejectReason: 0,
    });
    expect(h.answers).toEqual([{ deliveryId: D1, outcome: { state: "written" } }]);
    expect(h.wakeCommands).toHaveBeenCalledWith(T, R);
    expect(h.published).toEqual([
      expect.objectContaining({ type: "site.run.changed", missionRunId: RUN }),
    ]);
  });

  it("writes a rejection with its reason", async () => {
    const h = setup();
    await h.path.answer(h.conn, {
      deliveryId: D1,
      state: DeliveryState.DELIVERY_STATE_REJECTED,
      rejectReason: DeliveryRejectReason.DELIVERY_REJECT_REASON_HASH_MISMATCH,
    });
    expect(h.answers).toEqual([
      { deliveryId: D1, outcome: { state: "rejected", reason: "hash_mismatch" } },
    ]);
    expect(h.wakeCommands).not.toHaveBeenCalled();
  });

  it("expires a delivery past its deadline on the sweep, and offers the others", async () => {
    const h = setup({
      open: [open("d0000000-0000-4000-8000-000000000002")],
      due: [
        { tenantId: T, robotId: R, deliveryId: D1, runId: RUN, deadline: new Date(NOW - 1) },
        {
          tenantId: T,
          robotId: R,
          deliveryId: "d0000000-0000-4000-8000-000000000002",
          runId: RUN,
          deadline: new Date(NOW + 60_000),
        },
      ],
    });
    await h.path.sweep();
    expect(h.answers).toEqual([
      { deliveryId: D1, outcome: { state: "expired", reason: "delivery_expired" } },
    ]);
    expect(h.sent).toHaveLength(1);
  });
});
