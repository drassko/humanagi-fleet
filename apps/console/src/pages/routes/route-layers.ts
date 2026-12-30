/**
 * The planner's route on the shared map canvas (F-17a TP §7; plan item 18): the
 * path in the accent colour, 2 px, with direction arrows; numbered stop circles;
 * and the selected stop's ring. F-17b (TP §10): via-points as hollow accent
 * circles, a lock glyph at the middle of each locked leg, and in compare the
 * version's route dashed in the neutral colour. Colours come from the theme
 * (`readMapColours`), never raw values. The geometry is built by pure functions
 * the tests read.
 */
import type { Layer } from "@deck.gl/core";
import { PathStyleExtension, type PathStyleExtensionProps } from "@deck.gl/extensions";
import { IconLayer, PathLayer, ScatterplotLayer, TextLayer } from "@deck.gl/layers";
import type { MapColours, Rgba } from "@humanagi/design-system";
import type { StoredLeg } from "@humanagi/shared/routes";

export interface NodeXY {
  x: number;
  y: number;
}

export interface StopMark {
  /** 1-based, in route order. */
  n: number;
  x: number;
  y: number;
  selected: boolean;
}

export interface Arrow {
  x: number;
  y: number;
  /** Degrees, counter-clockwise from +x, as TextLayer's getAngle reads it. */
  angle: number;
}

/** The route's path as one polyline per leg, in map metres. */
export function routePaths(
  legs: readonly StoredLeg[],
  nodes: ReadonlyMap<number, NodeXY>,
): [number, number][][] {
  return legs.map((l) =>
    l.nodes.flatMap((id) => {
      const p = nodes.get(id);
      return p === undefined ? [] : [[p.x, p.y] as [number, number]];
    }),
  );
}

/** One arrow at the middle of each hop, pointing along it. */
export function routeArrows(paths: readonly [number, number][][]): Arrow[] {
  return paths.flatMap((path) =>
    path.slice(1).map((b, i) => {
      const a = path[i] as [number, number];
      return {
        x: (a[0] + b[0]) / 2,
        y: (a[1] + b[1]) / 2,
        angle: (Math.atan2(b[1] - a[1], b[0] - a[0]) * 180) / Math.PI,
      };
    }),
  );
}

/** The POI stops, numbered in route order. */
export function stopMarks(
  stopNodes: readonly number[],
  nodes: ReadonlyMap<number, NodeXY>,
  selected: number | null,
): StopMark[] {
  return stopNodes.flatMap((id, i) => {
    const p = nodes.get(id);
    return p === undefined ? [] : [{ n: i + 1, x: p.x, y: p.y, selected: selected === i }];
  });
}

const alpha = (c: Rgba, a: number): Rgba => [c[0], c[1], c[2], a];

/** F-17b: the via-points to mark, by node id. */
export function viaMarks(via: readonly number[], nodes: ReadonlyMap<number, NodeXY>): NodeXY[] {
  return via.flatMap((id) => {
    const p = nodes.get(id);
    return p === undefined ? [] : [p];
  });
}

/** F-17b: a lock glyph at the middle of each locked leg's drawn path. */
export function lockMarks(
  paths: readonly [number, number][][],
  lockedLegs: readonly number[],
): NodeXY[] {
  return lockedLegs.flatMap((k) => {
    const path = paths[k];
    if (path === undefined || path.length === 0) return [];
    const mid = path[Math.floor((path.length - 1) / 2)] as [number, number];
    const next = path[Math.min(path.length - 1, Math.floor((path.length - 1) / 2) + 1)] as [
      number,
      number,
    ];
    return [{ x: (mid[0] + next[0]) / 2, y: (mid[1] + next[1]) / 2 }];
  });
}

/** Lucide's `lock`, as an icon the canvas can draw (masked, so it takes the accent colour). */
const LOCK_ICON =
  "data:image/svg+xml;utf8," +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><rect width="18" height="11" x="3" y="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>',
  );
const DASH = new PathStyleExtension({ dash: true });

export interface RouteLayerExtras {
  /** Every via-point node of the route. */
  vias?: readonly number[];
  /** The indices of the locked legs (`legs[k]` is the leg into stop k, or the end). */
  lockedLegs?: readonly number[];
  /** Compare (TP §10): the version's legs and its own map version's node positions. */
  compare?: { legs: readonly StoredLeg[]; nodes: ReadonlyMap<number, NodeXY> } | null;
}

export function routeLayers(
  legs: readonly StoredLeg[],
  stopNodes: readonly number[],
  nodes: ReadonlyMap<number, NodeXY>,
  selected: number | null,
  colours: MapColours,
  extras: RouteLayerExtras = {},
): Layer[] {
  const paths = routePaths(legs, nodes);
  const marks = stopMarks(stopNodes, nodes, selected);
  const compare = extras.compare ?? null;
  return [
    ...(compare === null
      ? []
      : [
          new PathLayer<[number, number][], PathStyleExtensionProps<[number, number][]>>({
            id: "route-compare",
            data: routePaths(compare.legs, compare.nodes),
            getPath: (p) => p,
            getColor: colours.neutral,
            getWidth: 2,
            widthUnits: "pixels",
            getDashArray: [4, 3],
            dashJustified: true,
            extensions: [DASH],
            pickable: false,
          }),
        ]),
    new PathLayer<[number, number][]>({
      id: "route-path",
      data: paths,
      getPath: (p) => p,
      getColor: colours.accent,
      getWidth: 2,
      widthUnits: "pixels",
      pickable: false,
    }),
    new TextLayer<Arrow>({
      id: "route-arrows",
      data: routeArrows(paths),
      getPosition: (a) => [a.x, a.y],
      getText: () => "›",
      getAngle: (a) => a.angle,
      getSize: 16,
      getColor: colours.accent,
      pickable: false,
    }),
    new ScatterplotLayer<StopMark>({
      id: "route-stops",
      data: marks,
      getPosition: (m) => [m.x, m.y],
      getRadius: 10,
      radiusUnits: "pixels",
      getFillColor: alpha(colours.accent, 230),
      stroked: false,
      pickable: false,
    }),
    // The selected stop's ring (CLAUDE.md §20.7): 2 px `accent`, clear of the filled circle.
    new ScatterplotLayer<StopMark>({
      id: "route-stop-ring",
      data: marks.filter((m) => m.selected),
      getPosition: (m) => [m.x, m.y],
      getRadius: 15,
      radiusUnits: "pixels",
      filled: false,
      stroked: true,
      getLineColor: colours.accent,
      lineWidthUnits: "pixels",
      getLineWidth: 2,
      pickable: false,
    }),
    new ScatterplotLayer<NodeXY>({
      id: "route-vias",
      data: viaMarks(extras.vias ?? [], nodes),
      getPosition: (m) => [m.x, m.y],
      getRadius: 6,
      radiusUnits: "pixels",
      filled: false,
      stroked: true,
      getLineColor: colours.accent,
      lineWidthUnits: "pixels",
      getLineWidth: 2,
      pickable: false,
    }),
    // Decorative: the stop list carries the lock state in words (TP §10).
    new IconLayer<NodeXY>({
      id: "route-locks",
      data: lockMarks(paths, extras.lockedLegs ?? []),
      getPosition: (m) => [m.x, m.y],
      getIcon: () => ({ url: LOCK_ICON, width: 24, height: 24, mask: true, id: "lock" }),
      getSize: 14,
      sizeUnits: "pixels",
      getColor: colours.accent,
      pickable: false,
    }),
    new TextLayer<StopMark>({
      id: "route-stop-numbers",
      data: marks,
      getPosition: (m) => [m.x, m.y],
      getText: (m) => String(m.n),
      getSize: 11,
      getColor: colours.free,
      fontWeight: 600,
      pickable: false,
    }),
  ];
}
