/**
 * An audit entry as handler code queues it with `q.audit` (F-05, Technical
 * Plan §5), and the checks made before it is appended. A failed check is a
 * programming error: `AuditEntryInvalid`, answered as a 500.
 */
import { Value } from "typebox/value";
import { actionSpec, OUTCOME_STAGES, type AuditAction, type Stage } from "./actions.js";

export interface AuditEntry {
  action: AuditAction;
  /** Defaults to `done`. */
  stage?: Stage;
  /** The `requested` row an outcome answers (Technical Plan §6). */
  correlatesSeq?: bigint;
  target: { kind: string; id?: string };
  /** What a person typed as the reason; never names or contact details written by code. */
  reason?: string;
  /** IDs and fixed values only, in the action's declared shape. */
  details?: Record<string, unknown>;
}

/** The checked entry, as `db.tx` passes it to `app.audit_append`. */
export interface CheckedEntry {
  action: string;
  stage: Stage;
  correlatesSeq: bigint | null;
  targetKind: string;
  targetId: string | null;
  reason: string | null;
  details: Record<string, unknown>;
}

export class AuditEntryInvalid extends Error {
  override name = "AuditEntryInvalid";
}

/**
 * The database's CHECK limits `details::text` to 2,048 bytes. jsonb's text
 * form has wider separators than JSON.stringify ("a": 1 against "a":1), so the
 * API stops at 1,900 bytes, which covers that difference for IDs and short values.
 */
export const DETAILS_MAX_BYTES = 1_900;
export const REASON_MAX_CHARS = 500;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function checkEntry(entry: AuditEntry): CheckedEntry {
  const spec = actionSpec(entry.action);
  if (spec === undefined) throw new AuditEntryInvalid(`Unknown audit action ${entry.action}`);
  const stage = entry.stage ?? "done";
  if (!spec.stages.includes(stage)) {
    throw new AuditEntryInvalid(`Stage ${stage} is not allowed for ${entry.action}`);
  }
  if (entry.target.kind !== spec.targetKind) {
    throw new AuditEntryInvalid(
      `Target kind ${entry.target.kind} is not ${spec.targetKind} for ${entry.action}`,
    );
  }
  if (entry.target.id !== undefined && !UUID.test(entry.target.id)) {
    throw new AuditEntryInvalid("Target ID is not a UUID");
  }
  const details = entry.details ?? {};
  if (!Value.Check(spec.details, details)) {
    throw new AuditEntryInvalid(`Details do not match the shape of ${entry.action}`);
  }
  if (Buffer.byteLength(JSON.stringify(details), "utf8") > DETAILS_MAX_BYTES) {
    throw new AuditEntryInvalid(`Details are longer than ${DETAILS_MAX_BYTES} bytes`);
  }
  if (entry.reason !== undefined && [...entry.reason].length > REASON_MAX_CHARS) {
    throw new AuditEntryInvalid(`Reason is longer than ${REASON_MAX_CHARS} characters`);
  }
  const needsRequest = (OUTCOME_STAGES as readonly string[]).includes(stage);
  if (needsRequest !== (entry.correlatesSeq !== undefined)) {
    throw new AuditEntryInvalid(
      needsRequest
        ? `An outcome (${stage}) needs the requested row's sequence number`
        : `Only an outcome may name a requested row`,
    );
  }
  return {
    action: entry.action,
    stage,
    correlatesSeq: entry.correlatesSeq ?? null,
    targetKind: entry.target.kind,
    targetId: entry.target.id ?? null,
    reason: entry.reason ?? null,
    details,
  };
}
