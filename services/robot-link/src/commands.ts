/**
 * The command path in robot-link (F-08 §7; rules 4, 16, 19).
 *
 * Delivery: a queued command is sent on the robot's ready stream when api's
 * `robot.command.queued` wake-up arrives, when the stream becomes ready (the
 * re-offer after a reconnect), and on the 1.5 s sweep that covers any missed
 * wake-up. A command is never sent at or after its expiry, and each command is
 * sent once per stream, unless the robot answers CLOCK_UNKNOWN, when it is
 * sent again 1 s later while unexpired.
 *
 * Answers: ACCEPTED, REJECTED and COMPLETED move the command's state forward,
 * with an audit row as actor robot and a `robot.command.changed` event, in one
 * transaction; a replayed or duplicate answer changes nothing (R5). The sweep
 * moves a command still queued 5 s after its expiry to `expired` (actor
 * system). Answers that cannot be written wait in the AnswerBuffer.
 */
import { AckState, Command, RejectReason, MissionResult, type CommandAck } from "@humanagi/proto";
import {
  AuditEntryInvalid,
  AuditMissing,
  TenantContextMissing,
  TransactionControlRefused,
  type DueCommand,
  type Query,
} from "@humanagi/db";
import type { LiveBus } from "@humanagi/shared/live";
import type { Logger } from "@humanagi/shared";
import { AnswerBuffer } from "./answer-buffer.js";
import type { Connection } from "./connection.js";
import type { Move, Moved, Repo } from "./repo.js";
import type { Stats } from "./stats.js";

/** "not confirmed" in the console: the time-to-live plus 5 s (packages/proto README). */
export const EXPIRY_GRACE_MS = 5_000;
export const CLOCK_RETRY_MS = 1_000;
export const SWEEP_MS = 1_500;
/** At most this many commands are tracked for the ack latency at once. */
const MAX_TRACKED = 10_000;

export interface CommandPathDeps {
  repo: Repo;
  bus: LiveBus;
  stats: Stats;
  log: Logger;
  /** The robot's current, ready stream, if any. */
  connection(tenantId: string, robotId: string): Connection | undefined;
  /** The robot's site from the certificate list, for events. */
  siteOf(tenantId: string, robotId: string): string | undefined;
  /** The queued commands of every tenant (app.robot_link_due_commands()). */
  due(): Promise<DueCommand[]>;
  now?: () => number;
  buffer?: AnswerBuffer;
  /**
   * F-18a: runs in the move's transaction when a dispatch command's state moved,
   * so its run moves with it (rejected, expired, completed).
   */
  onMoved?: (q: Query, m: Move, moved: Moved) => Promise<void>;
}

/**
 * An answer the database refuses for good: the same write would fail again,
 * so it must not hold up the buffer or the expiry. Data, integrity and
 * privilege or schema errors (SQLSTATE classes 22, 23 and 42), and an entry
 * our own code rejects. Everything else, above all an unreachable database
 * (ENOTFOUND, ECONNREFUSED, a pool timeout, 57P01, 57P03) or a commit with an
 * unknown outcome (a replayed move changes nothing), is kept for a retry.
 */
const REFUSED_CLASSES = new Set(["22", "23", "42"]);
const refusedForGood = (err: unknown): boolean => {
  if (
    err instanceof AuditEntryInvalid ||
    err instanceof AuditMissing ||
    err instanceof TenantContextMissing ||
    err instanceof TransactionControlRefused
  ) {
    return true;
  }
  const code = (err as { code?: unknown } | null)?.code;
  return (
    typeof code === "string" && /^[0-9A-Z]{5}$/.test(code) && REFUSED_CLASSES.has(code.slice(0, 2))
  );
};

const lowerName = (name: string | undefined, prefix: string): string | undefined =>
  name?.startsWith(prefix) ? name.slice(prefix.length).toLowerCase() : undefined;

export class CommandPath {
  private sweepTimer: NodeJS.Timeout | undefined;
  private sweeping = false;
  private readonly delivering = new Map<string, Promise<void>>();
  /** Each robot's answers are written one at a time, in the order they arrived. */
  private readonly answering = new Map<string, Promise<void>>();
  private readonly retries = new Set<NodeJS.Timeout>();
  /** When each command was last sent, for the ack latency (§12); cleared on its answer. */
  private readonly sentAt = new Map<string, number>();
  /** Ack latencies of this stats period, in ms. */
  private latencies: number[] = [];
  readonly buffer: AnswerBuffer;
  private readonly now: () => number;

  constructor(private readonly deps: CommandPathDeps) {
    this.now = deps.now ?? Date.now;
    this.buffer = deps.buffer ?? new AnswerBuffer(deps.log);
  }

  start(everyMs = SWEEP_MS): void {
    this.sweepTimer = setInterval(() => void this.sweep(), everyMs);
    this.sweepTimer.unref();
  }

  stop(): void {
    clearInterval(this.sweepTimer);
    for (const t of this.retries) clearTimeout(t);
    this.retries.clear();
    this.buffer.drop();
  }

  /** api's wake-up, or a stream becoming ready: deliver that robot's queued commands. */
  wake(tenantId: string, robotId: string): Promise<void> {
    const key = `${tenantId}/${robotId}`;
    const running = this.delivering.get(key);
    if (running) return running.then(() => this.wake(tenantId, robotId));
    const run = this.deliver(tenantId, robotId).finally(() => this.delivering.delete(key));
    this.delivering.set(key, run);
    return run;
  }

  private async deliver(tenantId: string, robotId: string): Promise<void> {
    const conn = this.deps.connection(tenantId, robotId);
    if (!conn?.ready || !conn.isOpen) return;
    let queued;
    try {
      queued = await this.deps.repo.queued(tenantId, robotId, `robot-link:${conn.id}`);
    } catch (err) {
      this.deps.stats.inc("commands.load_failed");
      conn.log.warn({ event: "robot_link.command.load_failed", err }, "queued commands not read");
      return;
    }
    for (const c of queued) {
      if (conn.sentCommands.has(c.commandId)) continue;
      // Never at or after the expiry (rule 4).
      if (c.expiresAt.getTime() <= this.now()) continue;
      const command = Command.decode(c.payload);
      conn.sentCommands.add(c.commandId);
      conn.correlations.set(c.commandId, c.correlationId);
      conn.send({ command });
      if (this.sentAt.size < MAX_TRACKED) this.sentAt.set(c.commandId, this.now());
      this.deps.stats.inc("commands.sent");
      conn.log.info(
        {
          event: "robot_link.command.sent",
          command_id: c.commandId,
          correlation_id: c.correlationId,
          ttl_ms: command.ttlMs,
        },
        "command sent",
      );
    }
  }

  /**
   * A CommandAck from the robot (F-06: accepted, rejected with a reason,
   * completed). Queued behind the robot's earlier answers, so `completed`
   * never overtakes `accepted`.
   */
  answer(conn: Connection, ack: CommandAck): Promise<void> {
    const key = `${conn.identity.tenantId}/${conn.identity.robotId}`;
    const run = (this.answering.get(key) ?? Promise.resolve()).then(() =>
      this.answerNow(conn, ack),
    );
    const settled = run.catch(() => undefined);
    this.answering.set(key, settled);
    void settled.then(() => {
      if (this.answering.get(key) === settled) this.answering.delete(key);
    });
    return run;
  }

  private async answerNow(conn: Connection, ack: CommandAck): Promise<void> {
    const { tenantId, robotId } = conn.identity;
    const sent = this.sentAt.get(ack.commandId);
    if (sent !== undefined) {
      this.sentAt.delete(ack.commandId);
      if (this.latencies.length < MAX_TRACKED) this.latencies.push(this.now() - sent);
    }
    const correlationId = conn.correlations.get(ack.commandId);
    const log = conn.log.child({ command_id: ack.commandId, correlation_id: correlationId });
    if (
      ack.state === AckState.ACK_STATE_REJECTED &&
      ack.rejectReason === RejectReason.REJECT_REASON_CLOCK_UNKNOWN
    ) {
      // Not final (R5): offered again once the robot can judge its age.
      conn.sentCommands.delete(ack.commandId);
      const t = setTimeout(() => {
        this.retries.delete(t);
        void this.wake(tenantId, robotId);
      }, CLOCK_RETRY_MS);
      this.retries.add(t);
      log.info(
        { event: "robot_link.command.clock_unknown" },
        "robot has no clock yet; offered again in 1 s",
      );
      return;
    }
    const to =
      ack.state === AckState.ACK_STATE_ACCEPTED
        ? "accepted"
        : ack.state === AckState.ACK_STATE_REJECTED
          ? "rejected"
          : ack.state === AckState.ACK_STATE_COMPLETED
            ? "completed"
            : undefined;
    if (!to) {
      log.warn({ event: "robot_link.command.unknown_ack", state: ack.state }, "answer ignored");
      return;
    }
    const rejectReason =
      to === "rejected"
        ? (lowerName(RejectReason[ack.rejectReason], "REJECT_REASON_") ?? "unspecified")
        : undefined;
    const missionResult =
      to === "completed" && ack.missionResult !== undefined
        ? lowerName(MissionResult[ack.missionResult], "MISSION_RESULT_")
        : undefined;
    const move: Move = {
      tenantId,
      robotId,
      commandId: ack.commandId,
      to,
      answeredBy: robotId,
      requestId: correlationId ?? `robot-link:${conn.id}`,
      ...(rejectReason === undefined ? {} : { rejectReason }),
      ...(missionResult === undefined ? {} : { missionResult }),
    };
    log.info(
      { event: "robot_link.command.answered", state: to, reject_reason: rejectReason },
      "robot answered",
    );
    try {
      await this.write(move);
    } catch (err) {
      if (refusedForGood(err)) {
        this.refused(move, err);
        return;
      }
      this.deps.stats.inc("answers.buffered");
      this.buffer.push(move);
    }
  }

  private refused(m: Move, err: unknown): void {
    this.deps.stats.inc("answers.refused");
    this.deps.log.warn(
      { event: "robot_link.command.answer_refused", command_id: m.commandId, err },
      "answer not written",
    );
    this.buffer.unrecorded(m, "refused");
  }

  /** A buffered answer's write: a failure refused for good is logged and dropped. */
  private readonly rewrite = (m: Move): Promise<void> =>
    this.write(m).catch((err: unknown) => {
      if (!refusedForGood(err)) throw err;
      this.refused(m, err);
    });

  /** Writes the buffered answers if the database allows (at stop); never throws. */
  async drain(): Promise<void> {
    try {
      await this.buffer.flush(this.rewrite);
    } catch {
      // Still down: stop() logs what remains as unrecorded.
    }
  }

  /** Moves the state and publishes robot.command.changed, in one transaction. */
  private async write(m: Move): Promise<void> {
    const siteId = this.deps.siteOf(m.tenantId, m.robotId);
    const moved = await this.deps.repo.move(m, async (q: Query, row: Moved) => {
      if (row.verb === "dispatch") await this.deps.onMoved?.(q, m, row);
      if (!siteId) return;
      await this.deps.bus.publish(
        {
          v: 1,
          type: "robot.command.changed",
          tenantId: m.tenantId,
          siteId,
          robotId: m.robotId,
          commandId: m.commandId,
          at: new Date(this.now()).toISOString(),
        },
        q,
      );
    });
    // Commands by verb and final state (§12), e.g. commands.stop_request.completed.
    this.deps.stats.inc(moved ? `commands.${moved.verb}.${m.to}` : "answers.unchanged");
  }

  /**
   * Every 1.5 s: write buffered answers first (so a late answer wins over
   * expired), then expire commands 5 s past their expiry, then deliver the rest.
   */
  async sweep(): Promise<void> {
    if (this.sweeping) return;
    this.sweeping = true;
    try {
      if (this.buffer.size > 0) {
        try {
          await this.buffer.flush(this.rewrite);
        } catch {
          return; // still down: nothing expires while answers wait.
        }
      }
      let due: DueCommand[];
      try {
        due = await this.deps.due();
      } catch {
        return;
      }
      const robots = new Map<string, { tenantId: string; robotId: string }>();
      for (const d of due) {
        if (d.expiresAt.getTime() + EXPIRY_GRACE_MS <= this.now()) {
          await this.expire(d);
        } else if (d.expiresAt.getTime() > this.now()) {
          robots.set(`${d.tenantId}/${d.robotId}`, d);
        }
      }
      for (const r of robots.values()) await this.wake(r.tenantId, r.robotId);
    } finally {
      this.sweeping = false;
    }
  }

  /**
   * The 99th-percentile time from sending a command to the robot's first
   * answer, over the answers since the last call, in ms; null with none. The
   * stats line takes it once a period, which starts the next period.
   */
  takeAckLatencyP99(): number | null {
    const all = this.latencies.sort((a, b) => a - b);
    this.latencies = [];
    if (all.length === 0) return null;
    return all[Math.min(all.length - 1, Math.ceil(all.length * 0.99) - 1)] ?? null;
  }

  private async expire(d: DueCommand): Promise<void> {
    this.sentAt.delete(d.commandId);
    try {
      await this.write({
        tenantId: d.tenantId,
        robotId: d.robotId,
        commandId: d.commandId,
        to: "expired",
        // The command's correlation ID, as for every state move (§7).
        requestId: d.correlationId,
      });
      this.deps.log.info(
        {
          event: "robot_link.command.expired",
          command_id: d.commandId,
          correlation_id: d.correlationId,
          robot_id: d.robotId,
          tenant_id: d.tenantId,
        },
        "command expired unconfirmed",
      );
    } catch (err) {
      this.deps.log.warn(
        { event: "robot_link.command.expire_failed", command_id: d.commandId, err },
        "expiry not written",
      );
    }
  }
}
