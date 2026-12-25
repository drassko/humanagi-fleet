/**
 * The history read's limits and the stop rule's constants (F-14b, decisions
 * F14b-D1 to D3). Browser-safe: it imports nothing.
 */

/** A period is at most 12 hours (F14b-D1). */
export const HISTORY_MAX_SPAN_MS = 12 * 3_600_000;

/** At most 20 robots per read (F14b-D1). */
export const HISTORY_MAX_ROBOTS = 20;

/** A period starts at most 90 days back (F14b-D1; retention, ADR-0052). */
export const HISTORY_MAX_AGE_MS = 90 * 86_400_000;

/** A period keeps at most this many buckets per robot (F14b-D2). */
export const HISTORY_MAX_BUCKETS = 4_320;

/** A stop stays within this distance of where it began (F14b-D3; provisional). */
export const STOP_RADIUS_M = 0.5;

/** A stop lasts at least this long (F14b-D3). */
export const STOP_MIN_MS = 30_000;

/** Events received within this time of each other, with rising seq, are one replay (Technical Plan §4). */
export const REPLAY_WINDOW_MS = 2_000;

/** The bucket, in whole seconds, the read keeps one point from: 2 s up to 2 hours, then sized so a period keeps at most 4,320 buckets. */
export function bucketSeconds(spanMs: number): number {
  if (spanMs <= 2 * 3_600_000) return 2;
  return Math.ceil(spanMs / 1000 / HISTORY_MAX_BUCKETS);
}
