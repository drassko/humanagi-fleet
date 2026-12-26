/**
 * Snapping (F-15a design §13; plan item 34): a point snaps to the nearest node
 * within 0.3 m, otherwise to a 0.05 m grid (the display grid's resolution). The
 * same rule is the planar snapper given to the editable layers' draw modes: their
 * own snapper projects through Web Mercator, which is wrong in map metres
 * (build note P4).
 */
import type { MapDocument } from "@humanagi/shared/maps/editor";

export const SNAP_NODE_M = 0.3;
export const SNAP_GRID_M = 0.05;

export interface Snapped {
  x: number;
  y: number;
  /** The node snapped to, if any. */
  nodeId: number | null;
}

const grid = (v: number) => Math.round(v / SNAP_GRID_M) * SNAP_GRID_M;

export function snapPoint(
  doc: MapDocument,
  x: number,
  y: number,
  exclude: number | null = null,
): Snapped {
  let best: { d: number; id: number; x: number; y: number } | null = null;
  for (const n of doc.nodes) {
    if (n.id === exclude) continue;
    const d = Math.hypot(n.x - x, n.y - y);
    if (d <= SNAP_NODE_M && (best === null || d < best.d)) best = { d, id: n.id, x: n.x, y: n.y };
  }
  return best === null
    ? { x: grid(x), y: grid(y), nodeId: null }
    : { x: best.x, y: best.y, nodeId: best.id };
}

/** The editable layers' snapper (modeConfig.snapper): snaps a draw click to a node or the grid. */
export function planarSnapper(doc: MapDocument) {
  return {
    snap(event: { mapCoords: number[] }) {
      const [x = 0, y = 0] = event.mapCoords;
      const s = snapPoint(doc, x, y);
      return { mapCoords: [s.x, s.y], featureIndex: undefined };
    },
  };
}
