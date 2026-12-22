/**
 * Adding a job (F-20a, ADR-0050): `app.job_enqueue` runs inside the caller's
 * open tenant transaction, so the job commits or rolls back with the caller's
 * writes (rule 11). The tenant comes from the transaction and the correlation
 * ID is the transaction's request ID, both read by the database function.
 */
import type { QueueName } from "@humanagi/shared/jobs";
import type { Query } from "./audited-tx.js";

export interface EnqueueOptions {
  /** While an unfinished job with this key exists in the tenant and queue, nothing is added (1–200 characters). */
  uniqueKey?: string;
  /** The deadline after which the job is never claimed: 60 to 604,800 seconds; default 86,400. */
  expireInSeconds?: number;
}

/** The largest payload, measured as serialised JSON (`app.jobs.data`). */
export const MAX_JOB_DATA_BYTES = 65_536;

const ENQUEUE = "SELECT app.job_enqueue($1, $2::jsonb, $3::jsonb) AS id";

/**
 * Adds a job and returns its ID, or `null` when an unfinished job with the
 * same unique key already exists. Throws `RangeError` for options or a
 * payload the database would refuse.
 */
export async function enqueue(
  q: Query,
  queue: QueueName,
  data: Record<string, unknown>,
  options: EnqueueOptions = {},
): Promise<string | null> {
  const opts: Record<string, unknown> = {};
  if (options.uniqueKey !== undefined) {
    if (options.uniqueKey.length < 1 || options.uniqueKey.length > 200) {
      throw new RangeError("uniqueKey must be 1 to 200 characters");
    }
    opts["uniqueKey"] = options.uniqueKey;
  }
  if (options.expireInSeconds !== undefined) {
    const s = options.expireInSeconds;
    if (!Number.isInteger(s) || s < 60 || s > 604_800) {
      throw new RangeError("expireInSeconds must be a whole number from 60 to 604800");
    }
    opts["expireInSeconds"] = s;
  }
  const json = JSON.stringify(data);
  if (Buffer.byteLength(json, "utf8") > MAX_JOB_DATA_BYTES) {
    throw new RangeError(`job data exceeds ${MAX_JOB_DATA_BYTES} bytes`);
  }
  const rows = await q.query<{ id: string | null }>(ENQUEUE, [queue, json, JSON.stringify(opts)]);
  return rows[0]?.id ?? null;
}
