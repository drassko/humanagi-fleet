/**
 * Changes outside the database (F-05, Technical Plan §6): a Keycloak call or a
 * robot command cannot be rolled back, so the request is recorded before the
 * call and the outcome after it. F-08, F-31 and F-39 use this helper.
 *
 * 1. Transaction 1 makes the database change and queues a `requested` row.
 *    If its commit outcome is unknown, the outside call is not made.
 * 2. The outside call runs, only after that commit.
 * 3. Transaction 2 writes `succeeded` or `failed`, pointing at the request.
 * 4. Transaction 2 is attempted up to 3 times; a unique violation on the
 *    one-outcome index means an earlier attempt committed, so it counts.
 * 5. If it still fails, `audit.outcome.unrecorded` is logged with the
 *    request's sequence number, and the call's own result is returned: the
 *    outside change has happened, so the client must not be told otherwise.
 *
 * F-31 adds two optional hooks (Technical Plan §4, plan item 18):
 * - `refused(result)`: a call that answered but refused (for example a broker
 *   refusal) is recorded as `failed` and its result returned, not thrown.
 * - `complete(q, result)`: database writes that belong with a successful call,
 *   made in transaction 2 before the `succeeded` row, so they commit together.
 *   With `complete`, an outcome that cannot be recorded throws
 *   `OutcomeUnrecorded`: the writes did not happen, so the caller must retry.
 *
 * F-39 adds two optional, additive inputs (Technical Plan §2):
 * - `reason`: written on the `requested` row only.
 * - `complete` receives the `requested` row's sequence number as its third
 *   argument, so rows it writes elsewhere (a tenant chain) can point at the
 *   platform row that has already committed.
 */
import type { Logger } from "@humanagi/shared";
import type { AuditRef, Query } from "../audited-tx.js";
import type { AuditAction } from "./actions.js";

export interface OutsideEffect {
  action: AuditAction;
  target: { kind: string; id?: string };
  details?: Record<string, unknown>;
  /** Written on the `requested` row only (F-39). */
  reason?: string;
}

export const OUTCOME_ATTEMPTS = 3;

/** The outcome transaction, with its `complete` writes, failed every attempt (F-31). */
export class OutcomeUnrecorded extends Error {
  override name = "OutcomeUnrecorded";
}

export interface OutsideEffectHooks<R> {
  refused?: (result: R) => boolean;
  complete?: (q: Query, result: R, requestSeq: bigint) => Promise<void>;
}
const RETRY_DELAY_MS = 100;

function isRecordedAlready(err: unknown): boolean {
  const cause = (err as { cause?: unknown } | null)?.cause;
  const { code, constraint } = (cause ?? {}) as { code?: unknown; constraint?: unknown };
  return (
    code === "23505" &&
    typeof constraint === "string" &&
    constraint.endsWith("audit_events_one_outcome")
  );
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Runs one transaction. Callers pass `(fn) => db.tx(ctx, fn)` for a tenant
 * change or `(fn) => platformDb.platformTx(pctx, fn)` for a platform one (F-04).
 */
export type TxRunner = <T>(fn: (q: Query) => Promise<T>) => Promise<T>;

export async function runOutsideEffect<R>(
  run: TxRunner,
  effect: OutsideEffect,
  change: (q: Query) => Promise<void>,
  call: () => Promise<R>,
  logger: Pick<Logger, "error">,
  hooks: OutsideEffectHooks<R> = {},
): Promise<R> {
  const entry = {
    action: effect.action,
    target: effect.target,
    ...(effect.details === undefined ? {} : { details: effect.details }),
  };

  // 1. The change and the request, in one transaction. Any error, including
  //    CommitOutcomeUnknown, propagates before the call is made.
  let requested: AuditRef | undefined;
  await run(async (q) => {
    await change(q);
    requested = q.audit({
      ...entry,
      stage: "requested",
      ...(effect.reason === undefined ? {} : { reason: effect.reason }),
    });
  });
  if (requested === undefined) throw new Error("The requested row was not queued");
  const requestedSeq = requested.seq;

  // 2. The outside call.
  let result: R | undefined;
  let callError: unknown;
  let succeeded = true;
  try {
    result = await call();
  } catch (err) {
    succeeded = false;
    callError = err;
  }

  // 3–4. The outcome, attempted up to OUTCOME_ATTEMPTS times.
  const refused = succeeded && hooks.refused !== undefined && hooks.refused(result as R);
  const stage = succeeded && !refused ? "succeeded" : "failed";
  const complete = stage === "succeeded" ? hooks.complete : undefined;
  let lastError: unknown;
  let recorded = false;
  for (let attempt = 1; attempt <= OUTCOME_ATTEMPTS && !recorded; attempt += 1) {
    try {
      await run(async (q) => {
        if (complete !== undefined) await complete(q, result as R, requestedSeq);
        q.audit({ ...entry, stage, correlatesSeq: requestedSeq });
      });
      recorded = true;
    } catch (err) {
      if (isRecordedAlready(err)) {
        recorded = true;
      } else {
        lastError = err;
        if (attempt < OUTCOME_ATTEMPTS) await sleep(RETRY_DELAY_MS * attempt);
      }
    }
  }

  // 5. Never answer "not done" for a change that happened.
  if (!recorded) {
    logger.error(
      {
        event: "audit.outcome.unrecorded",
        action: effect.action,
        stage,
        requested_seq: requestedSeq.toString(),
        err: lastError,
      },
      "audit outcome not recorded",
    );
  }
  if (!succeeded) throw callError;
  if (!recorded && complete !== undefined) {
    throw new OutcomeUnrecorded("The outcome and its writes were not recorded", {
      cause: lastError,
    });
  }
  return result as R;
}
