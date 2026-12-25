/**
 * Gaps and frame spans (F-14b Technical Plan §4). Browser-safe.
 *
 * A gap is more than `MAX_JOIN_GAP_MS` (30 s) between two consecutive kept
 * points, or from the period's start to the first point, or from the last
 * point to its end. F-14a's speed breaks stay a drawing rule: they make no
 * gap here, so only the constant is shared, not `joins`.
 */
import { MAX_JOIN_GAP_MS } from "../maps/path.js";
import type { Frame, Gap, KeptPoint, PlacementRun } from "./types.js";

export function gaps(points: readonly KeptPoint[], fromMs: number, toMs: number): Gap[] {
  const out: Gap[] = [];
  const first = points[0];
  const last = points[points.length - 1];
  if (first === undefined || last === undefined) {
    return toMs > fromMs ? [{ from: fromMs, to: toMs, kind: "no_position" }] : [];
  }
  if (first.t - fromMs > MAX_JOIN_GAP_MS)
    out.push({ from: fromMs, to: first.t, kind: "no_position" });
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1];
    const b = points[i];
    if (a !== undefined && b !== undefined && b.t - a.t > MAX_JOIN_GAP_MS) {
      out.push({ from: a.t, to: b.t, kind: "no_position" });
    }
  }
  if (toMs - last.t > MAX_JOIN_GAP_MS) out.push({ from: last.t, to: toMs, kind: "no_position" });
  // Frame spans: consecutive points with frame unknown or geo, split at a gap.
  const kindOf = (f: Frame): Gap["kind"] | null =>
    f === "unknown" ? "not_localized" : f === "geo" ? "off_frame" : null;
  let open: Gap | null = null;
  let prev: KeptPoint | null = null;
  for (const p of points) {
    const kind = kindOf(p.frame);
    const joined = prev !== null && p.t - prev.t <= MAX_JOIN_GAP_MS;
    if (open !== null && (kind !== open.kind || !joined)) {
      out.push(open);
      open = null;
    }
    if (kind !== null) {
      if (open === null) open = { from: p.t, to: p.t, kind };
      else open.to = p.t;
    }
    prev = p;
  }
  if (open !== null) out.push(open);
  return out.sort((a, b) => a.from - b.from || a.to - b.to);
}

/** Consecutive points sharing frame, Map, basis and reason, as index runs. */
export function placementRuns(points: readonly KeptPoint[]): PlacementRun[] {
  const runs: PlacementRun[] = [];
  points.forEach((p, i) => {
    const run = runs[runs.length - 1];
    if (
      run !== undefined &&
      run.frame === p.frame &&
      run.mapId === p.mapId &&
      run.basis === p.basis &&
      run.reason === p.reason
    ) {
      run.last = i;
    } else {
      runs.push({
        first: i,
        last: i,
        frame: p.frame,
        mapId: p.mapId,
        basis: p.basis,
        reason: p.reason,
      });
    }
  });
  return runs;
}
