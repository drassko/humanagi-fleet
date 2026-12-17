/**
 * robot-link's own queries (F-08 §3, §7), through @humanagi/db's tx with
 * robot-link's tenant role: the queued commands of a robot, and the command
 * state moves with their audit rows (ADR-0035 amendment).
 */
import type { CoreDb, Query } from "@humanagi/db";

export type MoveTo = "accepted" | "rejected" | "completed" | "expired";

/**
 * The states a command may move from (F-08 §7). A late answer still moves an
 * expired command on; a robot replaying its remembered final answer (R5) can
 * move a queued command straight to completed.
 */
export const MOVES_FROM: Readonly<Record<MoveTo, readonly string[]>> = Object.freeze({
  accepted: ["queued", "expired"],
  rejected: ["queued", "expired"],
  completed: ["queued", "accepted", "expired"],
  expired: ["queued"],
});

export interface QueuedCommand {
  commandId: string;
  payload: Buffer;
  expiresAt: Date;
  correlationId: string;
}

export interface Move {
  tenantId: string;
  robotId: string;
  commandId: string;
  to: MoveTo;
  rejectReason?: string;
  missionResult?: string;
  /** The robot that answered, or undefined for the expiry sweep (actor system). */
  answeredBy?: string;
  /** The request ID of the transaction: the command's correlation ID when known. */
  requestId: string;
}

export interface Moved {
  verb: string;
  correlationId: string;
}

/**
 * Thrown inside a move's transaction when no row moved, to roll it back: an
 * UPDATE that waited on a row another answer changed has locked it, which
 * assigns a transaction ID, and the commit check would take that for a change
 * without an audit entry.
 */
const NO_MOVE = new Error("no move");

export class Repo {
  constructor(private readonly core: CoreDb) {}

  async queued(tenantId: string, robotId: string, requestId: string): Promise<QueuedCommand[]> {
    return this.core.tx({ tenantId, requestId, actor: { kind: "robot", robotId } }, async (q) => {
      const rows = await q.query<{
        id: string;
        payload: Buffer;
        expires_at: Date;
        correlation_id: string;
      }>(
        `SELECT id, payload, expires_at, correlation_id FROM app.commands
           WHERE robot_id = $1 AND state = 'queued' ORDER BY created_at`,
        [robotId],
      );
      return rows.map((r) => ({
        commandId: r.id,
        payload: r.payload,
        expiresAt: r.expires_at,
        correlationId: r.correlation_id,
      }));
    });
  }

  /**
   * Moves a command's state forward and writes the audit row in the same
   * transaction; returns undefined when no row moved (a replayed or duplicate
   * answer), rolling the transaction back, so it writes nothing.
   */
  async move(
    m: Move,
    also?: (q: Query, moved: Moved) => Promise<void>,
  ): Promise<Moved | undefined> {
    const actor = m.answeredBy
      ? ({ kind: "robot", robotId: m.answeredBy } as const)
      : ({ kind: "system" } as const);
    try {
      return await this.moveTx(m, actor, also);
    } catch (err) {
      if (err === NO_MOVE) return undefined;
      throw err;
    }
  }

  private moveTx(
    m: Move,
    actor: { kind: "robot"; robotId: string } | { kind: "system" },
    also?: (q: Query, moved: Moved) => Promise<void>,
  ): Promise<Moved> {
    return this.core.tx({ tenantId: m.tenantId, requestId: m.requestId, actor }, async (q) => {
      const rows = await q.query<{
        requested_seq: string;
        verb: string;
        ttl_ms: number;
        correlation_id: string;
      }>(
        `UPDATE app.commands
         SET state = $2, reject_reason = coalesce($3, reject_reason),
             mission_result = coalesce($4, mission_result), answered_at = now()
         WHERE id = $1 AND robot_id = $5 AND state = ANY($6::text[])
         RETURNING requested_seq::text AS requested_seq, verb, ttl_ms, correlation_id`,
        [
          m.commandId,
          m.to,
          m.rejectReason ?? null,
          m.missionResult ?? null,
          m.robotId,
          [...MOVES_FROM[m.to]],
        ],
      );
      const row = rows[0];
      if (!row) throw NO_MOVE;
      q.audit({
        action: "robots.command.issued",
        stage: m.to,
        correlatesSeq: BigInt(row.requested_seq),
        target: { kind: "robot", id: m.robotId },
        details: {
          command_id: m.commandId,
          verb: row.verb,
          ttl_ms: row.ttl_ms,
          ...(m.rejectReason === undefined ? {} : { reject_reason: m.rejectReason }),
          ...(m.missionResult === undefined ? {} : { mission_result: m.missionResult }),
        },
      });
      const moved = { verb: row.verb, correlationId: row.correlation_id };
      await also?.(q, moved);
      return moved;
    });
  }
}
