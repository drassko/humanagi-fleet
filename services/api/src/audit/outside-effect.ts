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
 */
import type { Logger } from "@humanagi/shared";
import type { AuditRef, Query } from "../db/index.js";
import type { AuditAction } from "./actions.js";

export interface OutsideEffect {
  action: AuditAction;
  target: { kind: string; id?: string };
  details?: Record<string, unknown>;
}

export const OUTCOME_ATTEMPTS = 3;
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
    requested = q.audit({ ...entry, stage: "requested" });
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
  const stage = succeeded ? "succeeded" : "failed";
  let lastError: unknown;
  let recorded = false;
  for (let attempt = 1; attempt <= OUTCOME_ATTEMPTS && !recorded; attempt += 1) {
    try {
      await run((q) => {
        q.audit({ ...entry, stage, correlatesSeq: requestedSeq });
        return Promise.resolve();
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
  return result as R;
}
