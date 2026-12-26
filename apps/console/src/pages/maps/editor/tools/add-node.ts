/**
 * The add-node tool (plan item 34; design §4): a click adds a node at the
 * snapped point, with an id from the reserved pool, facing level. Its height
 * is the ground level nearest the nearest node's height plus the robot height;
 * where two or more levels are within 3 m the page asks (LevelPicker); with no
 * ground in the cell the page says so at once.
 */
import { addNode, type GroundIndex, type MapDocument } from "@humanagi/shared/maps/editor";
import { snapPoint } from "./snap";

export interface Height {
  z: number;
  /** Candidate node heights to choose from, or null. */
  choose: number[] | null;
  noGround: boolean;
  /** True when no ground index was loaded and the height is an estimate. */
  estimated: boolean;
}

export type HeightResolver = (x: number, y: number, estimate: number) => Height;

/** The z of the node nearest (x, y): the height estimate for a new or moved node. */
export function nearestZ(doc: MapDocument, x: number, y: number): number {
  let best: { d: number; z: number } | null = null;
  for (const n of doc.nodes) {
    const d = Math.hypot(n.x - x, n.y - y);
    if (best === null || d < best.d) best = { d, z: n.z };
  }
  return best?.z ?? 0;
}

/** A height resolver over the ground index, or the estimate itself without one. */
export function heightResolver(ground: GroundIndex | null): HeightResolver {
  return (x, y, estimate) => {
    if (ground === null) return { z: estimate, choose: null, noGround: false, estimated: true };
    const h = ground.heightFor(x, y, estimate);
    if (h.kind === "none") return { z: estimate, choose: null, noGround: true, estimated: false };
    if (h.kind === "choose") {
      return {
        z: h.candidates[0] ?? estimate,
        choose: h.candidates,
        noGround: false,
        estimated: false,
      };
    }
    return { z: h.z, choose: null, noGround: false, estimated: false };
  };
}

export function addAt(
  doc: MapDocument,
  x: number,
  y: number,
  allocate: () => number,
  height: HeightResolver,
): { doc: MapDocument; id: number; height: Height } {
  const s = snapPoint(doc, x, y);
  const h = height(s.x, s.y, nearestZ(doc, s.x, s.y));
  const added = addNode(doc, allocate, { x: s.x, y: s.y, z: h.z, zSource: "ground_index" });
  return { ...added, height: h };
}
