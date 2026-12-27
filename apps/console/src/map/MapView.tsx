/**
 * The live map's drawing (F-14a Technical Plan §7, §9; plan item 40): deck.gl
 * with an OrthographicView in map metres, y up. Layers: the display grid
 * (BitmapLayer), F-13's route graph (LineLayer, blind edges dashed), the
 * last-hour paths (PathLayer, broken by `pathBreaks`), and the robot markers
 * (ScatterplotLayer and SolidPolygonLayer, from the design system's
 * `robotMarker`). Markers are sized in screen pixels, so the polygons are
 * rebuilt when the zoom changes. F-15a adds the published version's zones
 * (no-go and speed fills, dashed outlines, walls as dashed lines, speed
 * labels), docks and notes (labelled on hover); F-15b its POIs (diamonds, labelled on hover and
 * selection). Labels, the popover and the zoom buttons are
 * HTML over the canvas, except the speed zones' limit labels, which are a TextLayer
 * (F-15a P6; recorded in F-14a's drift report of 2026-12-27; the Map layers table
 * carries the same limits). Loaded only through MapView.lazy.ts.
 */
import {
  Deck,
  OrthographicView,
  OrthographicViewport,
  type OrthographicViewState,
  type PickingInfo,
} from "@deck.gl/core";
import { PathStyleExtension, type PathStyleExtensionProps } from "@deck.gl/extensions";
import {
  BitmapLayer,
  LineLayer,
  PathLayer,
  ScatterplotLayer,
  SolidPolygonLayer,
  TextLayer,
} from "@deck.gl/layers";
import {
  Button,
  parseColour,
  readMapColours,
  robotMarker,
  type MapColours,
  type RobotStatus,
  type Rgba,
} from "@humanagi/design-system";
import type { DocNote, DocZone } from "@humanagi/shared/maps/editor";
import { pathBreaks } from "@humanagi/shared/maps/path";
import { Maximize, Minus, Plus } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { RouteGraph } from "../pages/maps/maps-api";
import { useTheme } from "../shell/ThemeProvider";
import { fitView, probeWebGL2, type Bounds, type WebGLProbe } from "./fit";
import { downsample, paintGrid, type GridCodes } from "./grid-image";
import type { Track, TrackSnapshot } from "./pose-store";

export { fitView, probeWebGL2, type WebGLProbe } from "./fit";

/** A robot as the map draws it; its position comes from the tracks. */
export interface MapRobot {
  id: string;
  name: string;
  status: RobotStatus;
  /** Drawn hollow and dashed at its last known position. */
  offline: boolean;
  /** An extra ring in status-error (also when offline after an error). */
  error: boolean;
}

/** F-15a: the published version's zones, docks and notes, drawn under the robots. */
export interface MapOverlay {
  zones: readonly DocZone[];
  docks: readonly { id: number; x: number; y: number }[];
  notes: readonly DocNote[];
  /** F-15b: the version's POIs at their nodes' positions; aims are not drawn on the live map. */
  pois: readonly OverlayPoi[];
}

/** F-15b: one POI as the live map draws it. */
export interface OverlayPoi {
  id: string;
  name: string;
  nodeId: number;
  x: number;
  y: number;
}

interface ZoneDatum {
  id: string;
  kind: DocZone["kind"];
  ring: [number, number][];
  label: string | null;
  centre: [number, number];
}

const DASH = new PathStyleExtension({ dash: true });

function zoneData(zones: readonly DocZone[]): ZoneDatum[] {
  return zones.map((z) => {
    const ring =
      z.geometry.type === "Polygon" ? (z.geometry.coordinates[0] ?? []) : z.geometry.coordinates;
    const xs = ring.map((p) => p[0]);
    const ys = ring.map((p) => p[1]);
    return {
      id: z.id,
      kind: z.kind,
      ring,
      label: z.kind === "speed" && z.speedLimitMps !== null ? `${z.speedLimitMps} m/s` : null,
      centre: [(Math.min(...xs) + Math.max(...xs)) / 2, (Math.min(...ys) + Math.max(...ys)) / 2],
    };
  });
}

export interface MapGridImage {
  codes: GridCodes;
  resolutionM: number;
  /** The map-frame position of the image's lower-left corner (F-13 §8). */
  originX: number;
  originY: number;
}

export interface MapViewProps {
  /** The accessible name of the map area. */
  label: string;
  /** The display grid, or null while it is pending, failed or absent (a plain background). */
  grid: MapGridImage | null;
  graph: RouteGraph | null;
  tracks: TrackSnapshot;
  /** The robots to draw (those shown on the map); robots without a position on the Map are skipped. */
  robots: readonly MapRobot[];
  selected: string | null;
  onSelect: (robotId: string | null) => void;
  /** Shown beside the selected robot. */
  popover?: ReactNode;
  /** The robot to centre on when the map opens (`?robot=`). */
  focus?: string | null;
  /** For tests: whether WebGL2 exists, and the texture limit. */
  probe?: () => WebGLProbe;
  /** F-14b: stop markers (squares with a hole, `--text-secondary`, never a status colour). */
  stops?: readonly { id: string; x: number; y: number }[];
  /** F-14b: the route graph's named nodes, labelled on hover and selection (CLAUDE.md §20.7). */
  nodes?: readonly { id: number; x: number; y: number; name: string }[];
  selectedNode?: number | null;
  onNodeSelect?: (nodeId: number | null) => void;
  /** F-14b: called once the tracks given last have been drawn (for measurements). */
  onPathsReady?: () => void;
  /** F-15a: zones, docks and notes of the version drawn. */
  overlay?: MapOverlay | null;
}

function boundsOf(
  grid: MapGridImage | null,
  graph: RouteGraph | null,
  tracks: TrackSnapshot,
): Bounds | null {
  if (grid !== null) {
    const size = grid.resolutionM * grid.codes.factor;
    return [
      grid.originX,
      grid.originY,
      grid.originX + grid.codes.width * size,
      grid.originY + grid.codes.height * size,
    ];
  }
  const xs: number[] = [];
  const ys: number[] = [];
  for (const n of graph?.nodes ?? []) {
    xs.push(n.x);
    ys.push(n.y);
  }
  for (const t of tracks.values()) {
    if (t.latest?.onMap === true && t.latest.x !== null && t.latest.y !== null) {
      xs.push(t.latest.x);
      ys.push(t.latest.y);
    }
  }
  if (xs.length === 0) return null;
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}

/** Where a robot is drawn: its newest position, when it is on the drawn Map. */
function positionOf(
  track: Track | undefined,
): { x: number; y: number; heading: number | null } | null {
  const l = track?.latest;
  if (l === null || l === undefined || !l.onMap || l.x === null || l.y === null) return null;
  return { x: l.x, y: l.y, heading: l.heading };
}

const withAlpha = (c: Rgba, a: number): Rgba => [c[0], c[1], c[2], a];

function readGraphColour(): Rgba {
  const raw = getComputedStyle(document.documentElement).getPropertyValue("--border-control");
  return parseColour(raw) ?? [128, 128, 128, 255];
}

/** F-14b: the neutral colour of stop and node markers. */
function readSecondaryColour(): Rgba {
  const raw = getComputedStyle(document.documentElement).getPropertyValue("--text-secondary");
  return parseColour(raw) ?? [160, 160, 160, 255];
}

/** A square outline (outer ring, inner hole) centred on (x, y), half-sizes in world units. */
/** F-15b: a diamond with a hole, `outer` and `inner` half-diagonals in metres. */
function diamondRing(x: number, y: number, outer: number, inner: number): [number, number][][] {
  const ring = (h: number): [number, number][] => [
    [x, y + h],
    [x + h, y],
    [x, y - h],
    [x - h, y],
  ];
  return [ring(outer), ring(inner)];
}

function squareRing(x: number, y: number, outer: number, inner: number): [number, number][][] {
  const ring = (h: number): [number, number][] => [
    [x - h, y - h],
    [x + h, y - h],
    [x + h, y + h],
    [x - h, y + h],
  ];
  return [ring(outer), ring(inner)];
}

interface Polygon {
  polygon: [number, number][];
  colour: Rgba;
}

interface Marker {
  robot: MapRobot;
  at: { x: number; y: number; heading: number | null };
  style: ReturnType<typeof robotMarker>;
}
interface Ring {
  at: { x: number; y: number };
  radius: number;
  width: number;
  colour: Rgba;
}
interface Edge {
  from: [number, number];
  to: [number, number];
}
interface PathDatum {
  id: string;
  path: [number, number][];
  colour: Rgba;
}

/** A ring sector as a polygon, from `a0` to `a1` radians, radii in world units. */
function arc(
  x: number,
  y: number,
  r0: number,
  r1: number,
  a0: number,
  a1: number,
): [number, number][] {
  const steps = 4;
  const outer: [number, number][] = [];
  const inner: [number, number][] = [];
  for (let i = 0; i <= steps; i += 1) {
    const a = a0 + ((a1 - a0) * i) / steps;
    outer.push([x + r1 * Math.cos(a), y + r1 * Math.sin(a)]);
    inner.push([x + r0 * Math.cos(a), y + r0 * Math.sin(a)]);
  }
  return [...outer, ...inner.reverse()];
}

/** The heading wedge: base inside the circle, tip beyond the rings, in world units. */
function wedge(
  x: number,
  y: number,
  heading: number,
  baseR: number,
  tipR: number,
  halfWidth: number,
): [number, number][] {
  const c = Math.cos(heading);
  const s = Math.sin(heading);
  return [
    [x + c * baseR - s * halfWidth, y + s * baseR + c * halfWidth],
    [x + c * baseR + s * halfWidth, y + s * baseR - c * halfWidth],
    [x + c * tipR, y + s * tipR],
  ];
}

/** Pick radius on touch screens (Technical Plan §7); a mouse picks within 4 px. */
const TOUCH_PICK_PX = 44;
const MOUSE_PICK_PX = 4;
/** One step of the zoom buttons: twice or half the scale. */
const ZOOM_STEP = 1;
/** The error ring's pulse, where motion is allowed (CLAUDE.md §20.4). */
const PULSE_MS = 600;
const DASH_PX = 0.4;

export function MapView(props: MapViewProps) {
  const { label, grid, graph, tracks, robots, selected, onSelect, popover, focus } = props;
  const { stops, nodes: namedNodes, selectedNode, onNodeSelect, onPathsReady } = props;
  const overlay = props.overlay ?? null;
  const [hoveredNode, setHoveredNode] = useState<number | null>(null);
  const [hoveredNote, setHoveredNote] = useState<string | null>(null);
  // F-15b: the hovered and the selected POI; either shows its label.
  const [hoveredPoi, setHoveredPoi] = useState<string | null>(null);
  const [selectedPoi, setSelectedPoi] = useState<string | null>(null);
  const zones = useMemo(() => zoneData(overlay?.zones ?? []), [overlay]);
  const probe = useMemo(() => (props.probe ?? probeWebGL2)(), [props.probe]);
  const { theme } = useTheme();
  const host = useRef<HTMLDivElement>(null);
  const deck = useRef<Deck<OrthographicView> | null>(null);
  const [size, setSize] = useState<{ width: number; height: number } | null>(null);
  const [view, setView] = useState<OrthographicViewState | null>(null);
  const [pulse, setPulse] = useState(false);
  const focused = useRef(false);

  const colours: MapColours = useMemo(() => {
    void theme; // read again on a theme change
    return readMapColours(document.documentElement);
  }, [theme]);
  const graphColour = useMemo(() => {
    void theme;
    return readGraphColour();
  }, [theme]);
  const secondaryColour = useMemo(() => {
    void theme;
    return readSecondaryColour();
  }, [theme]);

  // The grid painted in the theme's colours, within the texture limit. Keyed
  // on the grid's values, not the object: painting and uploading it again on
  // every render (each position, each clock tick) is slow on software WebGL.
  const gridCodes = grid?.codes;
  const gridResolution = grid?.resolutionM;
  const gridX = grid?.originX;
  const gridY = grid?.originY;
  const gridImage = useMemo(() => {
    if (
      gridCodes === undefined ||
      gridResolution === undefined ||
      gridX === undefined ||
      gridY === undefined ||
      !probe.webgl2
    )
      return null;
    const codes = downsample(gridCodes, probe.maxTextureSize);
    const canvas = document.createElement("canvas");
    canvas.width = codes.width;
    canvas.height = codes.height;
    canvas
      .getContext("2d")
      ?.putImageData(new ImageData(paintGrid(codes, colours), codes.width, codes.height), 0, 0);
    const placed = {
      codes: gridCodes,
      resolutionM: gridResolution,
      originX: gridX,
      originY: gridY,
    };
    return { canvas, bounds: boundsOf(placed, null, new Map()) };
  }, [gridCodes, gridResolution, gridX, gridY, colours, probe]);

  // The canvas's size follows its box.
  useEffect(() => {
    const el = host.current;
    if (el === null) return;
    const measure = () => setSize({ width: el.clientWidth, height: el.clientHeight });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // Fit once something to fit is known, or centre on `focus` when it is drawn.
  const bounds = boundsOf(grid, graph, tracks);
  useEffect(() => {
    if (size === null) return;
    const target = focus === undefined || focus === null ? null : positionOf(tracks.get(focus));
    if (target !== null && !focused.current) {
      focused.current = true;
      const fitted = bounds === null ? null : fitView(bounds, size.width, size.height);
      setView({
        target: [target.x, target.y, 0],
        zoom: ((fitted?.zoom as number | undefined) ?? 4) + 1,
      });
      return;
    }
    if (view === null && bounds !== null) setView(fitView(bounds, size.width, size.height));
  }, [size, bounds, focus, tracks, view]);

  // The error ring pulses unless the person asked for less motion.
  const anyError = robots.some((r) => r.error || r.status === "error");
  useEffect(() => {
    if (!anyError || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
    const timer = setInterval(() => setPulse((p) => !p), PULSE_MS);
    return () => clearInterval(timer);
  }, [anyError]);

  // Escape clears the selection.
  useEffect(() => {
    if (selected === null) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onSelect(null);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [selected, onSelect]);

  // deck.gl: one instance for the component's life.
  const select = useRef(onSelect);
  const nodeSelect = useRef(onNodeSelect);
  const pathsReady = useRef(onPathsReady);
  const readyPending = useRef(false);
  useEffect(() => {
    select.current = onSelect;
    nodeSelect.current = onNodeSelect;
    pathsReady.current = onPathsReady;
  });
  // F-14b: new tracks are reported drawn after the next render.
  useEffect(() => {
    readyPending.current = true;
  }, [tracks]);
  useEffect(() => {
    const parent = host.current;
    if (!probe.webgl2 || parent === null) return;
    const coarse = window.matchMedia?.("(pointer: coarse)").matches ?? false;
    const d = new Deck<OrthographicView>({
      parent,
      views: new OrthographicView({ id: "map", flipY: false }),
      controller: { dragRotate: false, doubleClickZoom: true },
      pickingRadius: coarse ? TOUCH_PICK_PX : MOUSE_PICK_PX,
      viewState: { target: [0, 0, 0], zoom: 0 },
      onViewStateChange: ({ viewState }) => {
        setView(viewState);
        return viewState;
      },
      onClick: (info: PickingInfo<{ id?: string; nodeId?: number }>) => {
        // F-14b: a named node pick goes to the node selection, a robot pick to the robot's.
        if (info.layer?.id === "nodes") {
          nodeSelect.current?.(info.object?.nodeId ?? null);
          return;
        }
        if (info.layer?.id === "pois") {
          const id = info.object?.id ?? null;
          setSelectedPoi((current) => (current === id ? null : id));
          return;
        }
        select.current(info.object?.id ?? null);
      },
      onHover: (info: PickingInfo<{ id?: string; nodeId?: number; noteId?: string }>) => {
        setHoveredPoi(info.layer?.id === "pois" ? (info.object?.id ?? null) : null);
        setHoveredNode(info.layer?.id === "nodes" ? (info.object?.nodeId ?? null) : null);
        setHoveredNote(info.layer?.id === "notes" ? (info.object?.noteId ?? null) : null);
      },
      onAfterRender: () => {
        if (readyPending.current) {
          readyPending.current = false;
          pathsReady.current?.();
        }
      },
      getCursor: ({ isHovering, isDragging }) =>
        isDragging ? "grabbing" : isHovering ? "pointer" : "grab",
      layers: [],
    });
    deck.current = d;
    return () => {
      deck.current = null;
      d.finalize();
      // finalize() leaves the canvas in place: under StrictMode's second mount
      // (development builds) the stale canvas would sit over the new one and
      // take its clicks.
      for (const c of parent.querySelectorAll("canvas")) c.remove();
    };
  }, [probe.webgl2]);

  // The layers, rebuilt when the data, the theme, the selection or the zoom change.
  const zoom = (view?.zoom as number | undefined) ?? 0;
  const px = 1 / 2 ** zoom; // world units per screen pixel
  useEffect(() => {
    const d = deck.current;
    if (d === null || view === null) return;
    const drawn = robots
      .map((r) => ({ robot: r, at: positionOf(tracks.get(r.id)), track: tracks.get(r.id) }))
      .filter(
        (
          r,
        ): r is { robot: MapRobot; at: NonNullable<ReturnType<typeof positionOf>>; track: Track } =>
          r.at !== null && r.track !== undefined,
      );
    const markers: Marker[] = drawn.map(({ robot, at }) => ({
      robot,
      at,
      style: robotMarker(robot.status, {
        selected: robot.id === selected,
        offline: robot.offline,
        error: robot.error,
      }),
    }));
    const colourOf = (robot: MapRobot): Rgba =>
      colours.status[robot.offline ? "offline" : robot.status];

    // Paths: one per unbroken run; the selected robot's on top, in accent.
    const paths: PathDatum[] = [];
    for (const { robot, track } of drawn) {
      for (const run of pathBreaks(track.points, track.topSpeedMps)) {
        if (run.length < 2) continue;
        paths.push({
          id: robot.id,
          path: run.map((p) => [p.x, p.y]),
          colour: robot.id === selected ? colours.pathSelected : colours.path,
        });
      }
    }
    paths.sort((a, b) => Number(a.id === selected) - Number(b.id === selected));

    // Graph edges; blind edges as dashes of 0.4 m.
    const nodes = new Map((graph?.nodes ?? []).map((n) => [n.id, n]));
    const edges: Edge[] = [];
    for (const e of graph?.edges ?? []) {
      const a = nodes.get(e.a);
      const b = nodes.get(e.b);
      if (a === undefined || b === undefined) continue;
      if (!e.blind) {
        edges.push({ from: [a.x, a.y], to: [b.x, b.y] });
        continue;
      }
      const len = Math.hypot(b.x - a.x, b.y - a.y);
      const n = Math.max(1, Math.ceil(len / (2 * DASH_PX)));
      for (let i = 0; i < n; i += 1) {
        const t0 = (2 * i * DASH_PX) / len;
        const t1 = Math.min(1, t0 + DASH_PX / len);
        edges.push({
          from: [a.x + (b.x - a.x) * t0, a.y + (b.y - a.y) * t0],
          to: [a.x + (b.x - a.x) * t1, a.y + (b.y - a.y) * t1],
        });
      }
    }

    // Marker polygons in world units: wedge edges (halo), dashed outlines, wedges.
    const haloPolys: Polygon[] = [];
    const dashPolys: Polygon[] = [];
    const wedgePolys: Polygon[] = [];
    for (const { robot, at, style } of markers) {
      if (style.wedge !== null && at.heading !== null) {
        const tip = (style.radius + style.wedge.length) * px;
        const base = (style.radius - 3) * px;
        const hw = style.wedge.halfWidth * px;
        const edge = style.halo.width * px;
        haloPolys.push({
          polygon: wedge(at.x, at.y, at.heading, base, tip + edge, hw + edge),
          colour: colours.free,
        });
        wedgePolys.push({
          polygon: wedge(at.x, at.y, at.heading, base, tip, hw),
          colour: colourOf(robot),
        });
      }
      if (style.dash !== null) {
        const r1 = style.radius * px;
        const r0 = (style.radius - style.outlineWidth) * px;
        const mid = (style.radius - style.outlineWidth / 2) * px;
        const period = (style.dash[0] + style.dash[1]) * px;
        const count = Math.max(4, Math.floor((2 * Math.PI * mid) / period));
        const step = (2 * Math.PI) / count;
        const on = step * (style.dash[0] / (style.dash[0] + style.dash[1]));
        for (let i = 0; i < count; i += 1) {
          dashPolys.push({
            polygon: arc(at.x, at.y, r0, r1, i * step, i * step + on),
            colour: colourOf(robot),
          });
        }
      }
    }

    const rings: Ring[] = markers.flatMap(({ at, style }) =>
      style.rings.map((ring) => ({
        at,
        radius: ring.radius,
        width: ring.width,
        colour:
          ring.colourVar === "--accent"
            ? colours.accent
            : withAlpha(colours.errorRing, ring.pulse && pulse ? 128 : 255),
      })),
    );

    const layers = [
      gridImage !== null && gridImage.bounds !== null
        ? new BitmapLayer({
            id: "grid",
            image: gridImage.canvas,
            bounds: gridImage.bounds,
            textureParameters: { minFilter: "nearest", magFilter: "nearest" },
          })
        : null,
      // F-15a: zones in their reserved styles (CLAUDE.md §20.7), under the graph.
      new SolidPolygonLayer<ZoneDatum>({
        id: "zones",
        data: zones.filter((z) => z.kind !== "wall"),
        getPolygon: (z) => z.ring,
        getFillColor: (z) =>
          z.kind === "no_go" ? colours.zones.noGoFill : colours.zones.speedFill,
        updateTriggers: { getFillColor: [colours] },
      }),
      new PathLayer<ZoneDatum, PathStyleExtensionProps<ZoneDatum>>({
        id: "zone-outlines",
        data: zones,
        getPath: (z) => z.ring,
        getColor: (z) =>
          z.kind === "speed" ? colours.zones.speedOutline : colours.zones.noGoOutline,
        getWidth: 2,
        widthUnits: "pixels",
        getDashArray: [4, 3],
        dashJustified: true,
        extensions: [DASH],
        updateTriggers: { getColor: [colours] },
      }),
      new TextLayer<ZoneDatum>({
        id: "zone-labels",
        data: zones.filter((z) => z.label !== null),
        getPosition: (z) => z.centre,
        getText: (z) => z.label ?? "",
        getSize: 12,
        sizeUnits: "pixels",
        getColor: colours.neutral,
        fontFamily: "Roboto Mono, monospace",
        updateTriggers: { getColor: [colours] },
      }),
      new LineLayer<Edge>({
        id: "graph",
        data: edges,
        getSourcePosition: (e) => e.from,
        getTargetPosition: (e) => e.to,
        getColor: withAlpha(graphColour, 160),
        getWidth: 1,
        widthUnits: "pixels",
      }),
      new PathLayer<PathDatum>({
        id: "paths",
        data: paths,
        getPath: (p) => p.path,
        getColor: (p) => p.colour,
        getWidth: 2,
        widthUnits: "pixels",
        jointRounded: true,
        capRounded: true,
        updateTriggers: { getColor: [selected, colours] },
      }),
      // The halo: a map-free disk under each marker, and an edge around its wedge.
      new SolidPolygonLayer<Polygon>({
        id: "wedge-halos",
        data: haloPolys,
        getPolygon: (p) => p.polygon,
        getFillColor: (p) => p.colour,
      }),
      new ScatterplotLayer<Marker>({
        id: "halos",
        data: markers,
        getPosition: (m) => [m.at.x, m.at.y],
        getRadius: (m) => m.style.halo.radius,
        radiusUnits: "pixels",
        getFillColor: colours.free,
        updateTriggers: { getRadius: [selected], getFillColor: [colours] },
      }),
      new ScatterplotLayer<Marker & { id: string }>({
        id: "bodies",
        data: markers.map((m) => ({ ...m, id: m.robot.id })),
        getPosition: (m) => [m.at.x, m.at.y],
        getRadius: (m) =>
          m.style.hollow === null ? m.style.radius : m.style.radius - m.style.outlineWidth / 2,
        radiusUnits: "pixels",
        filled: true,
        stroked: true,
        getFillColor: (m) => (m.style.hollow === null ? colourOf(m.robot) : [0, 0, 0, 0]),
        getLineColor: (m) => (m.style.hollow === "solid" ? colourOf(m.robot) : [0, 0, 0, 0]),
        getLineWidth: (m) => m.style.outlineWidth,
        lineWidthUnits: "pixels",
        pickable: true,
        updateTriggers: { getFillColor: [colours, robots], getLineColor: [colours, robots] },
      }),
      new SolidPolygonLayer<Polygon>({
        id: "dashes",
        data: dashPolys,
        getPolygon: (p) => p.polygon,
        getFillColor: (p) => p.colour,
      }),
      new ScatterplotLayer<Ring>({
        id: "rings",
        data: rings,
        getPosition: (r) => [r.at.x, r.at.y],
        getRadius: (r) => r.radius,
        radiusUnits: "pixels",
        filled: false,
        stroked: true,
        getLineColor: (r) => r.colour,
        getLineWidth: (r) => r.width,
        lineWidthUnits: "pixels",
        updateTriggers: { getLineColor: [pulse, colours] },
      }),
      new SolidPolygonLayer<Polygon>({
        id: "wedges",
        data: wedgePolys,
        getPolygon: (p) => p.polygon,
        getFillColor: (p) => p.colour,
      }),
      // F-15a: docks, neutral rounded squares (the dock glyph is in the table twin).
      overlay !== null && overlay.docks.length > 0
        ? new SolidPolygonLayer<{ id: number; x: number; y: number }>({
            id: "docks",
            data: overlay.docks,
            getPolygon: (n) => squareRing(n.x, n.y, 7 * px, 0)[0] ?? [],
            getFillColor: secondaryColour,
            updateTriggers: { getPolygon: [px] },
          })
        : null,
      // F-15a: notes, small neutral squares, labelled on hover.
      overlay !== null && overlay.notes.length > 0
        ? new ScatterplotLayer<{ noteId: string; x: number; y: number }>({
            id: "notes",
            data: overlay.notes.map((n) => ({ noteId: n.id, x: n.x, y: n.y })),
            getPosition: (n) => [n.x, n.y],
            getRadius: 4,
            radiusUnits: "pixels",
            getFillColor: secondaryColour,
            pickable: true,
          })
        : null,
      // F-15b: POIs, 12 px diamonds with a grey outline (no result yet; CLAUDE.md §20.7),
      // filled in accent when selected; labelled on hover and selection.
      overlay !== null && overlay.pois.length > 0
        ? new SolidPolygonLayer<OverlayPoi>({
            id: "pois",
            data: overlay.pois,
            getPolygon: (p) =>
              p.id === selectedPoi
                ? diamondRing(p.x, p.y, 6 * px, 0)
                : diamondRing(p.x, p.y, 6 * px, 4.5 * px),
            getFillColor: (p) => (p.id === selectedPoi ? colours.accent : secondaryColour),
            pickable: true,
            updateTriggers: { getPolygon: [px, selectedPoi], getFillColor: [selectedPoi, colours] },
          })
        : null,
      // F-14b: stop markers, neutral squares with a hole, 12 px wide.
      stops !== undefined && stops.length > 0
        ? new SolidPolygonLayer<{ id: string; x: number; y: number }>({
            id: "stops",
            data: stops,
            getPolygon: (st) => squareRing(st.x, st.y, 6 * px, 4 * px),
            getFillColor: secondaryColour,
            updateTriggers: { getPolygon: [px] },
          })
        : null,
      // F-14b: named nodes, small hollow circles, pickable for their label.
      namedNodes !== undefined && namedNodes.length > 0
        ? new ScatterplotLayer<{ nodeId: number; x: number; y: number }>({
            id: "nodes",
            data: namedNodes.map((n) => ({ nodeId: n.id, x: n.x, y: n.y })),
            getPosition: (n) => [n.x, n.y],
            getRadius: 4,
            radiusUnits: "pixels",
            filled: false,
            stroked: true,
            getLineColor: secondaryColour,
            getLineWidth: 1.5,
            lineWidthUnits: "pixels",
            pickable: true,
          })
        : null,
    ];
    d.setProps({ layers, viewState: view });
  }, [
    view,
    px,
    gridImage,
    graph,
    graphColour,
    secondaryColour,
    tracks,
    robots,
    selected,
    colours,
    pulse,
    stops,
    namedNodes,
    zones,
    overlay,
    selectedPoi,
  ]);

  if (!probe.webgl2) {
    return (
      <div className="flex min-h-80 items-center justify-center rounded-lg border border-hf-subtle bg-hf-raised p-6">
        <p role="status" className="text-body text-hf-secondary">
          This device cannot draw the map (WebGL2 is not available).
        </p>
      </div>
    );
  }

  // The selected robot's label and popover, placed over its marker.
  const selectedAt = selected === null ? null : positionOf(tracks.get(selected));
  const selectedRobot = robots.find((r) => r.id === selected);
  let screen: [number, number] | null = null;
  if (selectedAt !== null && view !== null && size !== null) {
    const viewport = new OrthographicViewport({
      ...view,
      width: size.width,
      height: size.height,
      flipY: false,
    });
    const [sx, sy] = viewport.project([selectedAt.x, selectedAt.y]);
    if (sx !== undefined && sy !== undefined) screen = [sx, sy];
  }
  // F-14b: the hovered or selected named node's label, placed over it.
  const labelNodeId = hoveredNode ?? selectedNode ?? null;
  const labelNode =
    labelNodeId === null ? undefined : namedNodes?.find((n) => n.id === labelNodeId);
  let nodeScreen: [number, number] | null = null;
  if (labelNode !== undefined && view !== null && size !== null) {
    const viewport = new OrthographicViewport({
      ...view,
      width: size.width,
      height: size.height,
      flipY: false,
    });
    const [nx, ny] = viewport.project([labelNode.x, labelNode.y]);
    if (nx !== undefined && ny !== undefined) nodeScreen = [nx, ny];
  }
  // F-15a: the hovered note's text, placed over it.
  const note = hoveredNote === null ? undefined : overlay?.notes.find((n) => n.id === hoveredNote);
  let noteScreen: [number, number] | null = null;
  if (note !== undefined && view !== null && size !== null) {
    const viewport = new OrthographicViewport({
      ...view,
      width: size.width,
      height: size.height,
      flipY: false,
    });
    const [nx, ny] = viewport.project([note.x, note.y]);
    if (nx !== undefined && ny !== undefined) noteScreen = [nx, ny];
  }
  // F-15b: the hovered or selected POI's name, placed over it.
  const poiId = hoveredPoi ?? selectedPoi;
  const poi = poiId === null ? undefined : overlay?.pois.find((p) => p.id === poiId);
  let poiScreen: [number, number] | null = null;
  if (poi !== undefined && view !== null && size !== null) {
    const viewport = new OrthographicViewport({
      ...view,
      width: size.width,
      height: size.height,
      flipY: false,
    });
    const [nx, ny] = viewport.project([poi.x, poi.y]);
    if (nx !== undefined && ny !== undefined) poiScreen = [nx, ny];
  }
  const fit = () => {
    if (bounds !== null && size !== null) setView(fitView(bounds, size.width, size.height));
  };
  const zoomBy = (step: number) =>
    setView((v) => (v === null ? v : { ...v, zoom: ((v.zoom as number | undefined) ?? 0) + step }));

  return (
    <div className="relative min-h-80 flex-1 overflow-hidden rounded-lg border border-hf-subtle bg-hf-map-unknown">
      <div ref={host} role="img" aria-label={label} className="absolute inset-0" />
      {screen !== null && selectedRobot !== undefined ? (
        <div
          className="pointer-events-none absolute flex flex-col items-start gap-2"
          style={{ left: screen[0] + 20, top: screen[1] - 12 }}
        >
          <span className="rounded-sm bg-hf-overlay px-2 text-small text-hf-primary shadow-hf-overlay">
            {selectedRobot.name}
          </span>
          {popover !== undefined ? <div className="pointer-events-auto">{popover}</div> : null}
        </div>
      ) : null}
      {nodeScreen !== null && labelNode !== undefined ? (
        <span
          className="pointer-events-none absolute rounded-sm bg-hf-overlay px-2 text-small text-hf-primary shadow-hf-overlay"
          style={{ left: nodeScreen[0] + 8, top: nodeScreen[1] - 24 }}
        >
          {labelNode.name}
        </span>
      ) : null}
      {noteScreen !== null && note !== undefined ? (
        <span
          className="pointer-events-none absolute max-w-64 rounded-sm bg-hf-overlay px-2 text-small text-hf-primary shadow-hf-overlay"
          style={{ left: noteScreen[0] + 8, top: noteScreen[1] - 24 }}
        >
          {note.text}
        </span>
      ) : null}
      {poiScreen !== null && poi !== undefined ? (
        <span
          className="pointer-events-none absolute max-w-64 rounded-sm bg-hf-overlay px-2 text-small text-hf-primary shadow-hf-overlay"
          style={{ left: poiScreen[0] + 8, top: poiScreen[1] - 24 }}
        >
          {poi.name}
        </span>
      ) : null}
      <div className="absolute top-3 right-3 flex flex-col gap-2">
        <Button
          variant="secondary"
          icon={Plus}
          aria-label="Zoom in"
          onClick={() => zoomBy(ZOOM_STEP)}
        />
        <Button
          variant="secondary"
          icon={Minus}
          aria-label="Zoom out"
          onClick={() => zoomBy(-ZOOM_STEP)}
        />
        <Button variant="secondary" icon={Maximize} aria-label="Fit the map" onClick={fit} />
      </div>
    </div>
  );
}
