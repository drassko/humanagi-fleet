/**
 * The planner's route on the shared map canvas (F-17a TP §7; plan item 18): the
 * path in the accent colour, 2 px, with direction arrows; numbered stop circles;
 * and the selected stop's ring. Colours come from the theme (`readMapColours`),
 * never raw values. The geometry is built by pure functions the tests read.
 */
import type { Layer } from "@deck.gl/core";
import { PathLayer, ScatterplotLayer, TextLayer } from "@deck.gl/layers";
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

export function routeLayers(
  legs: readonly StoredLeg[],
  stopNodes: readonly number[],
  nodes: ReadonlyMap<number, NodeXY>,
  selected: number | null,
  colours: MapColours,
): Layer[] {
  const paths = routePaths(legs, nodes);
  const marks = stopMarks(stopNodes, nodes, selected);
  return [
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
