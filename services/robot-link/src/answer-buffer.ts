/**
 * Answers robot-link could not write during a database outage (F-08 §7). Kept
 * in memory in arrival order, bounded, and written in order when the database
 * returns, before the next expiry sweep. An answer lost on overflow, or still
 * buffered when robot-link stops, or refused for a reason other than an outage,
 * is logged as `audit.outcome.unrecorded`; an
 * answer to a command that is still unexpired is recovered anyway, because the
 * re-offer gets the robot's remembered answer (R5).
 */
import type { Logger } from "@humanagi/shared";
import type { Move } from "./repo.js";

export const ANSWER_BUFFER_MAX = 10_000;

export class AnswerBuffer {
  private readonly items: Move[] = [];

  constructor(
    private readonly log: Pick<Logger, "error">,
    private readonly max = ANSWER_BUFFER_MAX,
  ) {}

  get size(): number {
    return this.items.length;
  }

  push(m: Move): void {
    if (this.items.length >= this.max) {
      const dropped = this.items.shift();
      if (dropped) this.unrecorded(dropped, "overflow");
    }
    this.items.push(m);
  }

  /** Writes the buffered answers in order; stops at the first that still fails. */
  async flush(write: (m: Move) => Promise<void>): Promise<void> {
    while (this.items.length > 0) {
      const next = this.items[0];
      if (!next) break;
      await write(next);
      this.items.shift();
    }
  }

  /** At stop: every answer still buffered is logged as unrecorded. */
  drop(): void {
    for (const m of this.items.splice(0)) this.unrecorded(m, "stopped");
  }

  /** Logs an answer that will not be recorded: lost on overflow or stop, or refused by the database. */
  unrecorded(m: Move, why: "overflow" | "stopped" | "refused"): void {
    this.log.error(
      {
        event: "audit.outcome.unrecorded",
        why,
        command_id: m.commandId,
        robot_id: m.robotId,
        tenant_id: m.tenantId,
        state: m.to,
      },
      "a robot's answer to a command was not recorded",
    );
  }
}
