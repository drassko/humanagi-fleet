/**
 * The draw-wall tool (plan item 34): the editable layers' line mode, with the
 * planar snapper; a finished line becomes a wall zone (design §6: walls act
 * only through blocking findings).
 */
import type { DocZone } from "@humanagi/shared/maps/editor";

export function wallFrom(coordinates: number[][], id: string): DocZone {
  return {
    id,
    kind: "wall",
    geometry: { type: "LineString", coordinates: coordinates.map(([x = 0, y = 0]) => [x, y]) },
    speedLimitMps: null,
    zMin: null,
    zMax: null,
    name: null,
  };
}
