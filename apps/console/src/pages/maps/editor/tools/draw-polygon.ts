/**
 * The draw-polygon tool (plan item 34): the editable layers' polygon mode, with
 * the planar snapper; a finished polygon becomes a no-go or speed zone. A new
 * speed zone starts at 0.3 m/s, which the person then sets.
 */
import type { DocZone } from "@humanagi/shared/maps/editor";

export const NEW_SPEED_LIMIT = 0.3;

export function zoneFrom(ring: number[][], kind: "no_go" | "speed", id: string): DocZone {
  const points = ring.map(([x = 0, y = 0]) => [x, y] as [number, number]);
  const first = points[0];
  const last = points.at(-1);
  if (first !== undefined && last !== undefined && (first[0] !== last[0] || first[1] !== last[1])) {
    points.push([first[0], first[1]]);
  }
  return {
    id,
    kind,
    geometry: { type: "Polygon", coordinates: [points] },
    speedLimitMps: kind === "speed" ? NEW_SPEED_LIMIT : null,
    zMin: null,
    zMax: null,
    name: null,
  };
}
