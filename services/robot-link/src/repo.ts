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

// F-18a: deliveries and dispatched runs (design §5, §6) ---------------------

export interface OpenDelivery {
  deliveryId: string;
  runId: string;
  siteId: string;
  /** The encoded, signed DeliveryOffer, sent as stored. */
  offer: Buffer;
  deadline: Date;
}

/** What robot-link needs to build the dispatch command of a written delivery. */
interface DeliveryRow {
  id: string;
  site_id: string;
  run_id: string;
  files: { role: string; name: string; size: number; sha256: string }[];
  command_id: string;
  command_request_hash: Buffer;
  correlation_id: string;
  requested_seq: string;
  dispatched_seq: string;
  dispatched_by: string;
  /** Milliseconds since the delivery was created, when the query asks for it. */
  since_ms?: string;
}

export type DeliveryOutcome =
  | { state: "written" }
  | { state: "rejected"; reason: string }
  | { state: "expired"; reason: "delivery_expired" };

export interface DeliveryAnswered {
  deliveryId: string;
  runId: string;
  siteId: string;
  /** Set when the delivery was written: the dispatch command now queued. */
  commandId?: string;
  /** Milliseconds from the dispatch (the delivery's creation) to this answer (§10). */
  sinceDispatchMs: number;
}

/** The dispatch command's bytes for a written delivery (shared with api's raw dispatch). */
export type BuildDispatch = (c: {
  commandId: string;
  issuedAt: Date;
  ttlMs: number;
  revision: string;
  runId: string;
  missionName: string;
}) => Uint8Array;

/** The dispatch command's time-to-live (packages/proto README: 30 s for dispatch). */
export const DISPATCH_TTL_MS = 30_000;

/** The reasons a dispatched run fails (design §6's vocabulary). */
export type FailReason = string;

export class DispatchRepo {
  constructor(
    private readonly core: CoreDb,
    private readonly build: BuildDispatch,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async openDeliveries(
    tenantId: string,
    robotId: string,
    requestId: string,
  ): Promise<OpenDelivery[]> {
    return this.core.tx({ tenantId, requestId, actor: { kind: "robot", robotId } }, async (q) => {
      const rows = await q.query<{
        id: string;
        run_id: string;
        site_id: string;
        offer: Buffer;
        deadline: Date;
      }>(
        `SELECT id, run_id, site_id, offer, deadline FROM app.deliveries
         WHERE robot_id = $1 AND state = 'offered' AND deadline > now() ORDER BY created_at`,
        [robotId],
      );
      return rows.map((r) => ({
        deliveryId: r.id,
        runId: r.run_id,
        siteId: r.site_id,
        offer: r.offer,
        deadline: r.deadline,
      }));
    });
  }

  /**
   * A delivery's answer (or its expiry), in one audited transaction: written
   * queues the dispatch command with the `requested` row api wrote at dispatch,
   * so the robot's answers to it correlate as today; rejected or expired ends
   * the run `failed`. Returns undefined when the delivery was already answered.
   */
  async answerDelivery(
    tenantId: string,
    robotId: string,
    deliveryId: string,
    outcome: DeliveryOutcome,
    requestId: string,
    also?: (q: Query, answered: DeliveryAnswered) => Promise<void>,
  ): Promise<DeliveryAnswered | undefined> {
    const actor =
      outcome.state === "expired"
        ? ({ kind: "system" } as const)
        : ({ kind: "robot", robotId } as const);
    try {
      return await this.core.tx({ tenantId, requestId, actor }, async (q) => {
        const rows = await q.query<DeliveryRow>(
          `UPDATE app.deliveries SET state = $3, reason = $4, answered_at = now()
           WHERE id = $1 AND robot_id = $2 AND state = 'offered'
           RETURNING id, site_id, run_id, files, command_id, command_request_hash, correlation_id,
                     requested_seq::text AS requested_seq, dispatched_seq::text AS dispatched_seq,
                     dispatched_by,
                     (extract(epoch FROM now() - created_at) * 1000)::bigint::text AS since_ms`,
          [deliveryId, robotId, outcome.state, outcome.state === "written" ? null : outcome.reason],
        );
        const d = rows[0];
        if (!d) throw NO_MOVE;
        const answered: DeliveryAnswered = {
          deliveryId: d.id,
          runId: d.run_id,
          siteId: d.site_id,
          sinceDispatchMs: Number(d.since_ms ?? 0),
        };
        if (outcome.state === "written") {
          const mission = d.files.find((f) => f.role === "mission");
          if (mission === undefined) throw new Error("a delivery without a mission file");
          const issuedAt = new Date(Date.now());
          const payload = this.build({
            commandId: d.command_id,
            issuedAt,
            ttlMs: DISPATCH_TTL_MS,
            revision: mission.sha256,
            runId: d.run_id,
            missionName: mission.name,
          });
          await q.query(
            `INSERT INTO app.commands (tenant_id, id, robot_id, verb, payload, revision, issued_at,
               ttl_ms, expires_at, requested_seq, request_hash, issued_by, correlation_id)
             VALUES (app.current_tenant(), $1, $2, 'dispatch', $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
            [
              d.command_id,
              robotId,
              Buffer.from(payload),
              mission.sha256,
              issuedAt,
              DISPATCH_TTL_MS,
              new Date(issuedAt.getTime() + DISPATCH_TTL_MS),
              d.requested_seq,
              d.command_request_hash,
              d.dispatched_by,
              d.correlation_id,
            ],
          );
          q.audit({
            action: "missions.run.delivery_written",
            target: { kind: "mission_run", id: d.run_id },
            details: { robot_id: robotId, delivery_id: d.id },
          });
          answered.commandId = d.command_id;
        } else {
          const reason = `${outcome.state === "expired" ? "" : "delivery_rejected_"}${outcome.reason}`;
          // An offered delivery always belongs to an open run (failOpenRun closes both).
          if ((await failOpenRun(q, d.run_id, robotId, reason, d.id)) === undefined) throw NO_MOVE;
        }
        await also?.(q, answered);
        return answered;
      });
    } catch (err) {
      if (err === NO_MOVE) return undefined;
      throw err;
    }
  }

  /** Ends an open dispatched run `failed` with a reason (audited), or does nothing. */
  async failRun(
    tenantId: string,
    robotId: string,
    runId: string,
    reason: FailReason,
    requestId: string,
    also?: (q: Query, siteId: string) => Promise<void>,
  ): Promise<boolean> {
    try {
      return await this.core.tx({ tenantId, requestId, actor: { kind: "system" } }, async (q) => {
        const siteId = await failOpenRun(q, runId, robotId, reason);
        if (siteId === undefined) throw NO_MOVE;
        await also?.(q, siteId);
        return true;
      });
    } catch (err) {
      if (err === NO_MOVE) return false;
      throw err;
    }
  }

  /** The robot's open dispatched run, with when its dispatch command expires. */
  async openRun(
    tenantId: string,
    robotId: string,
    requestId: string,
  ): Promise<
    { runId: string; siteId: string; status: string; commandExpiresAt: Date | null } | undefined
  > {
    return this.core.tx({ tenantId, requestId, actor: { kind: "robot", robotId } }, async (q) => {
      const rows = await q.query<{
        id: string;
        site_id: string;
        mission_status: string;
        expires_at: Date | null;
      }>(
        `SELECT r.id, r.site_id, r.mission_status, c.expires_at
         FROM app.mission_runs r
         LEFT JOIN app.deliveries d ON d.run_id = r.id
         LEFT JOIN app.commands c ON c.id = d.command_id
         WHERE r.robot_id = $1 AND r.origin = 'dispatch'
           AND r.mission_status IN ('dispatched', 'running', 'paused')`,
        [robotId],
      );
      const r = rows[0];
      return r === undefined
        ? undefined
        : {
            runId: r.id,
            siteId: r.site_id,
            status: r.mission_status,
            commandExpiresAt: r.expires_at,
          };
    });
  }
}

/**
 * Inside a transaction that carries its own audit: a dispatch command's answer
 * moves its run (rejected, expired or completed), when the command belongs to
 * a delivery. Returns the run and site when a run moved.
 */
export async function runOfCommand(
  q: Query,
  commandId: string,
): Promise<{ runId: string; siteId: string; robotId: string } | undefined> {
  const rows = await q.query<{ run_id: string; site_id: string; robot_id: string }>(
    "SELECT run_id, site_id, robot_id FROM app.deliveries WHERE command_id = $1",
    [commandId],
  );
  const r = rows[0];
  return r === undefined ? undefined : { runId: r.run_id, siteId: r.site_id, robotId: r.robot_id };
}

/** Moves an open dispatched run to a final state inside the caller's audited transaction. */
export async function finishRun(
  q: Query,
  runId: string,
  robotId: string,
  to: "completed" | "aborted" | "failed",
  reason: string | null,
): Promise<boolean> {
  if (to === "failed")
    return (await failOpenRun(q, runId, robotId, reason ?? "failed")) !== undefined;
  const rows = await q.query<{ id: string }>(
    `UPDATE app.mission_runs
     SET mission_status = $2, mission_reason = $3, mission_ended_at = now()
     WHERE id = $1 AND origin = 'dispatch' AND mission_status IN ('dispatched', 'running', 'paused')
     RETURNING id`,
    [runId, to, reason],
  );
  return rows.length > 0;
}

/** Fails an open dispatched run and audits it; returns its site, or undefined when none moved. */
async function failOpenRun(
  q: Query,
  runId: string,
  robotId: string,
  reason: string,
  deliveryId?: string,
): Promise<string | undefined> {
  const rows = await q.query<{ site_id: string }>(
    `UPDATE app.mission_runs
     SET mission_status = 'failed', mission_reason = $2, mission_ended_at = now()
     WHERE id = $1 AND origin = 'dispatch' AND mission_status IN ('dispatched', 'running', 'paused')
     RETURNING site_id`,
    [runId, reason.slice(0, 48)],
  );
  const row = rows[0];
  if (row === undefined) return undefined;
  // Its delivery closes with it, so a late answer changes nothing.
  await q.query(
    `UPDATE app.deliveries SET state = 'expired', reason = $2, answered_at = now()
     WHERE run_id = $1 AND state = 'offered'`,
    [runId, reason.slice(0, 48)],
  );
  q.audit({
    action: "missions.run.failed",
    target: { kind: "mission_run", id: runId },
    details: {
      robot_id: robotId,
      reason: reason.slice(0, 48),
      ...(deliveryId === undefined ? {} : { delivery_id: deliveryId }),
    },
  });
  return row.site_id;
}
