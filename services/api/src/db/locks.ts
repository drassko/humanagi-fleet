/**
 * Session advisory locks on a small dedicated pool (F-31 §4; F-39 Technical
 * Plan §2). The lock never waits: a held lock answers "busy", and a pool with
 * no free connection throws `LockPoolBusy` (mapped to 503 with Retry-After).
 * Used by the API's email locks and the provisioning broker's locks.
 */
import type pg from "pg";
import { LockPoolBusy } from "./errors.js";

export async function tryAdvisoryLock<T>(
  pool: pg.Pool,
  key: string,
  fn: () => Promise<T>,
): Promise<T | "busy"> {
  let client: pg.PoolClient;
  try {
    client = await pool.connect();
  } catch (err) {
    throw new LockPoolBusy("No connection free for a lock", { cause: err });
  }
  let discard = false;
  try {
    const locked = await client.query<{ locked: boolean }>(
      "SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS locked",
      [key],
    );
    if (!locked.rows[0]?.locked) return "busy";
    try {
      return await fn();
    } finally {
      try {
        await client.query("SELECT pg_advisory_unlock(hashtextextended($1, 0))", [key]);
      } catch {
        // A destroyed connection releases its session locks.
        discard = true;
      }
    }
  } finally {
    client.release(discard);
  }
}
