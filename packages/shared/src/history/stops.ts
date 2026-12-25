/**
 * Stops (F-14b Technical Plan §4, decision F14b-D3). Browser-safe.
 *
 * Over consecutive map-frame kept points on one Map: a run starts at a point
 * and takes each next point while it is at most `MAX_JOIN_GAP_MS` after the
 * previous one and within `STOP_RADIUS_M` of the run's first point. A frame
 * change, a Map change, a gap or a point beyond the radius ends the run, and
 * that point starts the next one. A run of `STOP_MIN_MS` or more is a stop at
 * its first point's position; one touching the period's edge is open there.
 */
import { MAX_JOIN_GAP_MS } from "../maps/path.js";
import { STOP_MIN_MS, STOP_RADIUS_M } from "./limits.js";
import type { KeptPoint, Stop } from "./types.js";

type Placed = KeptPoint & { x: number; y: number; mapId: string };

const placed = (p: KeptPoint | undefined): p is Placed =>
  p !== undefined && p.frame === "map" && p.x !== null && p.y !== null && p.mapId !== null;

export function findStops(
  points: readonly KeptPoint[],
  fromMs: number,
  toMs: number,
  radiusM = STOP_RADIUS_M,
  minMs = STOP_MIN_MS,
): Stop[] {
  const stops: Stop[] = [];
  let start: Placed | null = null;
  let last: Placed | null = null;
  let firstIndex = -1;
  let lastIndex = -1;
  const close = (): void => {
    if (start !== null && last !== null && last.t - start.t >= minMs) {
      stops.push({
        from: start.t,
        to: last.t,
        x: start.x,
        y: start.y,
        mapId: start.mapId,
        // Open at an edge: the run begins at the first kept point after the
        // period's start (or ends at the last before its end) with no gap.
        openStart: firstIndex === 0 && start.t - fromMs <= MAX_JOIN_GAP_MS,
        openEnd: lastIndex === points.length - 1 && toMs - last.t <= MAX_JOIN_GAP_MS,
      });
    }
    start = null;
    last = null;
  };
  points.forEach((p, i) => {
    if (!placed(p)) {
      close();
      return;
    }
    if (start !== null && last !== null) {
      const joined = p.t - last.t <= MAX_JOIN_GAP_MS;
      const sameMap = p.mapId === start.mapId;
      const within = Math.hypot(p.x - start.x, p.y - start.y) <= radiusM;
      if (joined && sameMap && within) {
        last = p;
        lastIndex = i;
        return;
      }
      close();
    }
    start = p;
    last = p;
    firstIndex = i;
    lastIndex = i;
  });
  close();
  return stops;
}
