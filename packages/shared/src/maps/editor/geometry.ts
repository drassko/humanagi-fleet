/**
 * Planar geometry in the map frame, metres (F-15a plan item 14). Crossing,
 * containment and self-intersection come from `@turf/*` modules, which work
 * on plain coordinates; distances are computed here, because turf's distance
 * functions are geodesic (longitude and latitude), not planar.
 */
import { booleanIntersects } from "@turf/boolean-intersects";
import { booleanPointInPolygon } from "@turf/boolean-point-in-polygon";
import { kinks } from "@turf/kinks";
import type { LineString, Polygon } from "./document.js";

export type Point = [number, number];

/** The strip on each side of an edge used to decide which zones it touches (design Terms). */
export const CORRIDOR_HALF_WIDTH_M = 0.7;

const feature = <G>(geometry: G) => ({ type: "Feature" as const, properties: {}, geometry });

export function segmentIntersects(a: Point, b: Point, zone: LineString | Polygon): boolean {
  return booleanIntersects(
    feature({ type: "LineString" as const, coordinates: [a, b] }),
    feature(zone),
  );
}

export function pointInPolygon(p: Point, polygon: Polygon): boolean {
  return booleanPointInPolygon(p, polygon);
}

export function selfIntersects(zone: LineString | Polygon): boolean {
  return kinks(feature(zone) as Parameters<typeof kinks>[0]).features.length > 0;
}

function pointSegment(p: Point, a: Point, b: Point): number {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const len2 = dx * dx + dy * dy;
  const t =
    len2 === 0 ? 0 : Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len2));
  return Math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy));
}

function orient(a: Point, b: Point, c: Point): number {
  return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
}

function segmentsCross(a: Point, b: Point, c: Point, d: Point): boolean {
  const o1 = orient(a, b, c);
  const o2 = orient(a, b, d);
  const o3 = orient(c, d, a);
  const o4 = orient(c, d, b);
  return o1 * o2 <= 0 && o3 * o4 <= 0 && !(o1 === 0 && o2 === 0 && o3 === 0 && o4 === 0);
}

function segmentSegment(a: Point, b: Point, c: Point, d: Point): number {
  if (segmentsCross(a, b, c, d)) return 0;
  return Math.min(
    pointSegment(a, c, d),
    pointSegment(b, c, d),
    pointSegment(c, a, b),
    pointSegment(d, a, b),
  );
}

/** The planar distance from segment a–b to a zone: 0 when it crosses or lies inside it. */
export function segmentZoneDistance(a: Point, b: Point, zone: LineString | Polygon): number {
  const line = zone.type === "LineString" ? zone.coordinates : (zone.coordinates[0] ?? []);
  if (zone.type === "Polygon" && (pointInPolygon(a, zone) || pointInPolygon(b, zone))) return 0;
  let best = Infinity;
  for (let i = 1; i < line.length; i++) {
    best = Math.min(best, segmentSegment(a, b, line[i - 1] as Point, line[i] as Point));
    if (best === 0) return 0;
  }
  return best;
}

/** Whether an edge's corridor (0.7 m each side) touches a zone. */
export function corridorTouches(a: Point, b: Point, zone: LineString | Polygon): boolean {
  return segmentZoneDistance(a, b, zone) <= CORRIDOR_HALF_WIDTH_M;
}
