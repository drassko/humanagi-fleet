/**
 * Where a robot's drawn path breaks (F-14a Technical Plan §5, decision
 * F14a-D4). Browser-safe: the console runs it on live positions and on the
 * positions read alike; it imports nothing.
 *
 * Two consecutive points stay joined only if they are at most 30 s apart and
 * the straight line between them is one the robot could have driven in that
 * time: no longer than the time × its model's top speed × 1.5. Anything else
 * (a link drop, an offline period, a re-localization jump) breaks the line, so
 * a straight segment never stands for a path the robot could not have taken.
 */

/** A gap longer than this breaks the line whatever the distance. */
export const MAX_JOIN_GAP_MS = 30_000;

/** Margin over the top speed before a move counts as a jump. */
export const SPEED_MARGIN = 1.5;

/**
 * The top speed used while a robot model's `max_speed_mps` is unknown.
 * Input 4 (robot specifications) not received; the positions read's
 * `topSpeedMps` replaces this once `robot_models.max_speed_mps` is filled.
 */
export const STAND_IN_TOP_SPEED_MPS = 2.0;

export interface PathPoint {
  /** Time in milliseconds (any epoch, the same for every point). */
  t: number;
  /** Metres in the map frame. */
  x: number;
  y: number;
}

/** True when `b`, following `a`, may be joined to it by a straight segment. */
export function joins(a: PathPoint, b: PathPoint, topSpeedMps: number): boolean {
  const dt = b.t - a.t;
  if (dt < 0 || dt > MAX_JOIN_GAP_MS) return false;
  const distance = Math.hypot(b.x - a.x, b.y - a.y);
  return distance <= (dt / 1000) * topSpeedMps * SPEED_MARGIN;
}

/**
 * Splits time-ordered points into runs that may each be drawn as one line.
 * `topSpeedMps` null or not positive means unknown: the stand-in is used.
 */
export function pathBreaks<P extends PathPoint>(
  points: readonly P[],
  topSpeedMps: number | null = null,
): P[][] {
  const speed = topSpeedMps !== null && topSpeedMps > 0 ? topSpeedMps : STAND_IN_TOP_SPEED_MPS;
  const runs: P[][] = [];
  let run: P[] = [];
  for (const p of points) {
    const last = run[run.length - 1];
    if (last !== undefined && !joins(last, p, speed)) {
      runs.push(run);
      run = [];
    }
    run.push(p);
  }
  if (run.length > 0) runs.push(run);
  return runs;
}
