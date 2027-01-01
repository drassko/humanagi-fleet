/**
 * The delivery path in robot-link (F-18a design §5), mirroring the command path
 * (commands.ts): an open delivery's signed offer is sent on the robot's ready
 * stream when api's `robot.delivery.queued` wake-up arrives, when the stream
 * becomes ready (the offer again after a reconnect), and on the 1.5 s sweep that
 * also expires deliveries past their deadline. Each offer is sent once per
 * stream. The robot's DeliveryAck is written in one audited transaction: written
 * queues the dispatch command, whose own loop then sends it; rejected or expired
 * ends the run `failed`.
 */
import {
  DeliveryOffer,
  DeliveryRejectReason,
  DeliveryState,
  type DeliveryAck,
} from "@humanagi/proto";
import type { DueDelivery, Query } from "@humanagi/db";
import type { LiveBus } from "@humanagi/shared/live";
import type { Logger } from "@humanagi/shared";
import type { Connection } from "./connection.js";
import type { DeliveryAnswered, DeliveryOutcome, DispatchRepo } from "./repo.js";
import type { Stats } from "./stats.js";

export const DELIVERY_SWEEP_MS = 1_500;

export interface DeliveryPathDeps {
  repo: DispatchRepo;
  bus: LiveBus;
  stats: Stats;
  log: Logger;
  connection(tenantId: string, robotId: string): Connection | undefined;
  /** The open deliveries of every tenant (app.robot_link_due_deliveries()). */
  due(): Promise<DueDelivery[]>;
  /** Wakes the command path for a robot once a delivery queued its dispatch command. */
  wakeCommands(tenantId: string, robotId: string): void;
  now?: () => number;
}

const reasonOf = (r: DeliveryRejectReason): string => {
  const name = DeliveryRejectReason[r];
  return typeof name === "string" && name.startsWith("DELIVERY_REJECT_REASON_")
    ? name.slice("DELIVERY_REJECT_REASON_".length).toLowerCase()
    : "unspecified";
};

export class DeliveryPath {
  private sweepTimer: NodeJS.Timeout | undefined;
  private sweeping = false;
  private readonly delivering = new Map<string, Promise<void>>();
  private readonly now: () => number;

  constructor(private readonly deps: DeliveryPathDeps) {
    this.now = deps.now ?? Date.now;
  }

  start(everyMs = DELIVERY_SWEEP_MS): void {
    this.sweepTimer = setInterval(() => void this.sweep(), everyMs);
    this.sweepTimer.unref();
  }

  stop(): void {
    clearInterval(this.sweepTimer);
  }

  /** api's wake-up, or a stream becoming ready: offer that robot's open deliveries. */
  wake(tenantId: string, robotId: string): Promise<void> {
    const key = `${tenantId}/${robotId}`;
    const running = this.delivering.get(key);
    if (running) return running.then(() => this.wake(tenantId, robotId));
    const run = this.offer(tenantId, robotId).finally(() => this.delivering.delete(key));
    this.delivering.set(key, run);
    return run;
  }

  private async offer(tenantId: string, robotId: string): Promise<void> {
    const conn = this.deps.connection(tenantId, robotId);
    if (!conn?.ready || !conn.isOpen || !conn.deliveries) return;
    let open;
    try {
      open = await this.deps.repo.openDeliveries(tenantId, robotId, `robot-link:${conn.id}`);
    } catch (err) {
      this.deps.stats.inc("deliveries.load_failed");
      conn.log.warn({ event: "robot_link.delivery.load_failed", err }, "open deliveries not read");
      return;
    }
    for (const d of open) {
      if (conn.sentDeliveries.has(d.deliveryId)) continue;
      conn.sentDeliveries.add(d.deliveryId);
      conn.send({ deliveryOffer: DeliveryOffer.decode(d.offer) });
      this.deps.stats.inc("deliveries.offered");
      conn.log.info(
        { event: "robot_link.delivery.offered", delivery_id: d.deliveryId, run_id: d.runId },
        "delivery offered",
      );
    }
  }

  /** A DeliveryAck from the robot (R12): written or rejected, once per delivery. */
  async answer(conn: Connection, ack: DeliveryAck): Promise<void> {
    const { tenantId, robotId } = conn.identity;
    const outcome: DeliveryOutcome | undefined =
      ack.state === DeliveryState.DELIVERY_STATE_WRITTEN
        ? { state: "written" }
        : ack.state === DeliveryState.DELIVERY_STATE_REJECTED
          ? { state: "rejected", reason: reasonOf(ack.rejectReason) }
          : undefined;
    const log = conn.log.child({ delivery_id: ack.deliveryId });
    if (outcome === undefined) {
      log.warn({ event: "robot_link.delivery.unknown_ack", state: ack.state }, "answer ignored");
      return;
    }
    log.info(
      {
        event: "robot_link.delivery.acked",
        state: outcome.state,
        ...(outcome.state === "rejected" ? { reason: outcome.reason } : {}),
      },
      "robot answered a delivery",
    );
    await this.write(tenantId, robotId, ack.deliveryId, outcome, `robot-link:${conn.id}`);
  }

  private async write(
    tenantId: string,
    robotId: string,
    deliveryId: string,
    outcome: DeliveryOutcome,
    requestId: string,
  ): Promise<void> {
    let answered: DeliveryAnswered | undefined;
    try {
      answered = await this.deps.repo.answerDelivery(
        tenantId,
        robotId,
        deliveryId,
        outcome,
        requestId,
        (q, a) => this.changed(q, tenantId, robotId, a.siteId, a.runId),
      );
    } catch (err) {
      this.deps.stats.inc("deliveries.answer_failed");
      this.deps.log.warn(
        { event: "robot_link.delivery.answer_failed", delivery_id: deliveryId, err },
        "delivery answer not written",
      );
      return;
    }
    if (answered === undefined) {
      this.deps.stats.inc("deliveries.unchanged");
      return;
    }
    this.deps.stats.inc(`deliveries.${outcome.state}`);
    // §10: the time from dispatch to the robot's answer.
    this.deps.log.info(
      {
        event: "robot_link.delivery.answered",
        delivery_id: deliveryId,
        run_id: answered.runId,
        state: outcome.state,
        since_dispatch_ms: answered.sinceDispatchMs,
      },
      "delivery answer written",
    );
    if (answered.commandId !== undefined) this.deps.wakeCommands(tenantId, robotId);
  }

  private async changed(
    q: Query,
    tenantId: string,
    robotId: string,
    siteId: string,
    runId: string,
  ) {
    await this.deps.bus.publish(
      {
        v: 1,
        type: "site.run.changed",
        tenantId,
        siteId,
        robotId,
        missionRunId: runId,
        at: new Date(this.now()).toISOString(),
      },
      q,
    );
  }

  /** Every 1.5 s: expire deliveries past their deadline, offer the rest. */
  async sweep(): Promise<void> {
    if (this.sweeping) return;
    this.sweeping = true;
    try {
      let due: DueDelivery[];
      try {
        due = await this.deps.due();
      } catch {
        return;
      }
      const robots = new Map<string, { tenantId: string; robotId: string }>();
      for (const d of due) {
        if (d.deadline.getTime() <= this.now()) {
          await this.write(
            d.tenantId,
            d.robotId,
            d.deliveryId,
            { state: "expired", reason: "delivery_expired" },
            `robot-link:sweep:${d.deliveryId}`,
          );
        } else {
          robots.set(`${d.tenantId}/${d.robotId}`, d);
        }
      }
      for (const r of robots.values()) await this.wake(r.tenantId, r.robotId);
    } finally {
      this.sweeping = false;
    }
  }
}
