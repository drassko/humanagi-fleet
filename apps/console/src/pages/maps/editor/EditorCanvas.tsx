/**
 * The map editor's canvas (F-15a design §13; plan items 29, 33–35): deck.gl
 * with the live map's OrthographicView in map metres, y up, its fit and its
 * display grid painting (MapView's helpers), and the editor's layers: zones
 * (no-go, speed, walls, in their reserved styles from `readMapColours`), the
 * route graph, docks, notes, the selection and edit handles in `accent`, the
 * held node of the connect tool and the measure line. Walls and polygons are
 * drawn with the community editable layers, with the planar snapper (the
 * library's own snapper is Web Mercator; build note P4). Loaded with the
 * editor page only.
 */
import {
  Deck,
  OrthographicView,
  type Layer,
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
  DrawLineStringMode,
  DrawPolygonMode,
  EditableGeoJsonLayer,
  SnappableMode,
} from "@deck.gl-community/editable-layers";
import { Button, readMapColours, type MapColours, type Rgba } from "@humanagi/design-system";
import { capturePans, nodeYaw, rayBearing, type MapDocument } from "@humanagi/shared/maps/editor";
import { Maximize, Minus, Plus } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { downsample, paintGrid } from "../../../map/grid-image";
import { fitView, probeWebGL2, type WebGLProbe } from "../../../map/fit";
import type { MapGridImage } from "../../../map/MapView";
import { useTheme } from "../../../shell/ThemeProvider";
import type { Measure } from "./tools/measure";
import type { Pick, Selection } from "./tools/select";
import { planarSnapper } from "./tools/snap";

export type Tool =
  | "select"
  | "move"
  | "add-node"
  | "connect"
  | "draw-wall"
  | "draw-no-go"
  | "draw-speed"
  | "add-note"
  | "make-poi"
  | "measure";

export type LayerId = "graph" | "walls" | "no_go" | "speed" | "docks" | "notes" | "pois";

export interface CanvasEvent {
  x: number;
  y: number;
  pick: Pick;
}

export interface EditorCanvasProps {
  label: string;
  grid: MapGridImage | null;
  doc: MapDocument;
  tool: Tool;
  selection: Selection;
  hidden: ReadonlySet<LayerId>;
  locked: ReadonlySet<LayerId>;
  held: number | null;
  measure: Measure;
  /** Comparison outlines (P5): element keys to outline in accent. */
  outlined?: ReadonlySet<string>;
  readOnly: boolean;
  onClick: (e: CanvasEvent) => void;
  onDrag: (nodeId: number, x: number, y: number, phase: "move" | "end") => void;
  onDrawn: (kind: "wall" | "no_go" | "speed", coordinates: number[][]) => void;
  probe?: () => WebGLProbe;
  /** F-17a: layers drawn above the map's own (the route planner's route); the editor passes none. */
  extraLayers?: readonly Layer[];
}

const DASH = new PathStyleExtension({ dash: true });
const withAlpha = (c: Rgba, a: number): Rgba => [c[0], c[1], c[2], a];
/** F-15b (F15b-D7): no descriptor gives a field of view, so every aim ray says so. */
export const FOV_UNKNOWN = "Field of view unknown";

interface PoiMark {
  id: string;
  x: number;
  y: number;
}

const diamond = (x: number, y: number, h: number): [number, number][] => [
  [x, y + h],
  [x + h, y],
  [x, y - h],
  [x - h, y],
];

export interface Ray {
  from: [number, number];
  to: [number, number];
  selected: boolean;
}

/** One 3 m ray per capturing aim step, from the POI's node at the step's pan (F-15b TP §3). */
export function aimRays(doc: MapDocument, selection: Selection): Ray[] {
  const nodes = new Map(doc.nodes.map((n) => [n.id, n]));
  return doc.pois.flatMap((p) => {
    const n = nodes.get(p.nodeId);
    if (n === undefined) return [];
    const selected = selection?.kind === "poi" && selection.id === p.id;
    return capturePans(p.aim).map(({ panDeg }) => {
      const bearing = rayBearing(nodeYaw(n), panDeg);
      return {
        from: [n.x, n.y] as [number, number],
        to: [n.x + 3 * Math.cos(bearing), n.y + 3 * Math.sin(bearing)] as [number, number],
        selected,
      };
    });
  });
}

interface ZoneDatum {
  id: string;
  kind: "wall" | "no_go" | "speed";
  ring: [number, number][];
  label: string | null;
  centre: [number, number];
}

function boundsOf(
  grid: MapGridImage | null,
  doc: MapDocument,
): [number, number, number, number] | null {
  if (grid !== null) {
    const size = grid.resolutionM * grid.codes.factor;
    return [
      grid.originX,
      grid.originY,
      grid.originX + grid.codes.width * size,
      grid.originY + grid.codes.height * size,
    ];
  }
  if (doc.nodes.length === 0) return null;
  const xs = doc.nodes.map((n) => n.x);
  const ys = doc.nodes.map((n) => n.y);
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}

export function EditorCanvas(props: EditorCanvasProps) {
  const { label, grid, doc, tool, selection, hidden, locked, held, measure, readOnly } = props;
  const probe = useMemo(() => (props.probe ?? probeWebGL2)(), [props.probe]);
  const { theme } = useTheme();
  const host = useRef<HTMLDivElement>(null);
  const deck = useRef<Deck<OrthographicView> | null>(null);
  const [size, setSize] = useState<{ width: number; height: number } | null>(null);
  const [view, setView] = useState<OrthographicViewState | null>(null);
  const dragging = useRef<number | null>(null);
  const handlers = useRef(props);
  useEffect(() => {
    handlers.current = props;
  });
  // The draw modes keep the feature being drawn: one instance per tool for the
  // component's life, never rebuilt on a render. The snapper reads the latest
  // document through the handlers ref.
  const drawModes = useMemo(() => {
    const snapper = {
      snap: (event: { mapCoords: number[] }) => planarSnapper(handlers.current.doc).snap(event),
    };
    return {
      wall: {
        mode: new SnappableMode(new DrawLineStringMode()),
        config: { enableSnapping: true, snapper },
      },
      polygon: {
        mode: new SnappableMode(new DrawPolygonMode()),
        config: { enableSnapping: true, snapper },
      },
      data: { type: "FeatureCollection", features: [] } as never,
    };
  }, []);

  const colours: MapColours = useMemo(() => {
    void theme;
    return readMapColours(document.documentElement);
  }, [theme]);

  const gridCodes = grid?.codes;
  const gridImage = useMemo(() => {
    if (grid === null || gridCodes === undefined || !probe.webgl2) return null;
    const codes = downsample(gridCodes, probe.maxTextureSize);
    const canvas = document.createElement("canvas");
    canvas.width = codes.width;
    canvas.height = codes.height;
    canvas
      .getContext("2d")
      ?.putImageData(new ImageData(paintGrid(codes, colours), codes.width, codes.height), 0, 0);
    const s = grid.resolutionM * grid.codes.factor;
    return {
      canvas,
      bounds: [
        grid.originX,
        grid.originY,
        grid.originX + grid.codes.width * s,
        grid.originY + grid.codes.height * s,
      ] as [number, number, number, number],
    };
  }, [grid, gridCodes, colours, probe]);

  useEffect(() => {
    const el = host.current;
    if (el === null) return;
    const measureBox = () => setSize({ width: el.clientWidth, height: el.clientHeight });
    measureBox();
    const observer = new ResizeObserver(measureBox);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const bounds = boundsOf(grid, doc);
  useEffect(() => {
    if (size !== null && view === null && bounds !== null)
      setView(fitView(bounds, size.width, size.height));
  }, [size, bounds, view]);

  // One deck.gl instance for the component's life; events read the latest props.
  useEffect(() => {
    const parent = host.current;
    if (!probe.webgl2 || parent === null) return;
    const pickOf = (
      info: PickingInfo<{ nodeId?: number; a?: number; b?: number; id?: string }>,
    ): Pick => {
      const id = info.layer?.id;
      if (id === "nodes") return { layer: "node", nodeId: info.object?.nodeId ?? -1 };
      if (id === "edges" && info.object?.a !== undefined && info.object.b !== undefined) {
        return { layer: "edge", edge: [info.object.a, info.object.b] };
      }
      if (id === "zones" || id === "walls") return { layer: "zone", zoneId: info.object?.id ?? "" };
      if (id === "notes") return { layer: "note", noteId: info.object?.id ?? "" };
      if (id === "pois") return { layer: "poi", poiId: info.object?.id ?? "" };
      return { layer: null };
    };
    const d = new Deck<OrthographicView>({
      parent,
      views: new OrthographicView({ id: "map", flipY: false }),
      controller: { dragRotate: false, doubleClickZoom: false },
      pickingRadius: 6,
      viewState: { target: [0, 0, 0], zoom: 0 },
      onViewStateChange: ({ viewState }) => {
        setView(viewState);
        return viewState;
      },
      onClick: (info) => {
        const [x = 0, y = 0] = info.coordinate ?? [];
        handlers.current.onClick({ x, y, pick: pickOf(info) });
      },
      onDragStart: (info) => {
        const p = pickOf(info);
        if (handlers.current.tool === "move" && !handlers.current.readOnly && p.layer === "node") {
          dragging.current = p.nodeId ?? null;
        }
      },
      onDrag: (info) => {
        const id = dragging.current;
        if (id === null) return;
        const [x = 0, y = 0] = info.coordinate ?? [];
        handlers.current.onDrag(id, x, y, "move");
      },
      onDragEnd: (info) => {
        const id = dragging.current;
        dragging.current = null;
        if (id === null) return;
        const [x = 0, y = 0] = info.coordinate ?? [];
        handlers.current.onDrag(id, x, y, "end");
      },
      getCursor: ({ isHovering, isDragging }) =>
        isDragging
          ? "grabbing"
          : isHovering
            ? "pointer"
            : handlers.current.tool === "select"
              ? "grab"
              : "crosshair",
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

  const zoom = (view?.zoom as number | undefined) ?? 0;
  const px = 1 / 2 ** zoom;
  useEffect(() => {
    const d = deck.current;
    if (d === null || view === null) return;
    const nodes = new Map(doc.nodes.map((n) => [n.id, n]));
    const zones: ZoneDatum[] = doc.zones
      .filter((z) => !hidden.has(z.kind === "wall" ? "walls" : z.kind))
      .map((z) => {
        const ring =
          z.geometry.type === "Polygon"
            ? (z.geometry.coordinates[0] ?? [])
            : z.geometry.coordinates;
        const xs = ring.map((p) => p[0]);
        const ys = ring.map((p) => p[1]);
        return {
          id: z.id,
          kind: z.kind,
          ring: ring,
          label: z.kind === "speed" && z.speedLimitMps !== null ? `${z.speedLimitMps} m/s` : z.name,
          centre: [
            (Math.min(...xs) + Math.max(...xs)) / 2,
            (Math.min(...ys) + Math.max(...ys)) / 2,
          ] as [number, number],
        };
      });
    const isSelectedZone = (id: string) => selection?.kind === "zone" && selection.id === id;
    const outlined = props.outlined ?? new Set<string>();
    const rays = aimRays(doc, selection);
    const poiMarks: PoiMark[] = doc.pois.flatMap((p) => {
      const n = nodes.get(p.nodeId);
      return n === undefined ? [] : [{ id: p.id, x: n.x + 10 * px, y: n.y + 10 * px }];
    });
    const edges = doc.edges
      .map((e) => ({ ...e, from: nodes.get(e.a), to: nodes.get(e.b) }))
      .filter((e) => e.from !== undefined && e.to !== undefined);
    const nodeSelected = (id: number) =>
      (selection?.kind === "node" && selection.id === id) || held === id;
    const edgeSelected = (a: number, b: number) =>
      selection?.kind === "edge" &&
      ((selection.a === a && selection.b === b) || (selection.a === b && selection.b === a));
    const dockSquare = (x: number, y: number, h: number): [number, number][] => [
      [x - h, y - h],
      [x + h, y - h],
      [x + h, y + h],
      [x - h, y + h],
    ];
    const drawing =
      !readOnly && (tool === "draw-wall" || tool === "draw-no-go" || tool === "draw-speed");
    const drawKind = tool === "draw-wall" ? "wall" : tool === "draw-no-go" ? "no_go" : "speed";
    const layers = [
      gridImage !== null
        ? new BitmapLayer({
            id: "grid",
            image: gridImage.canvas,
            bounds: gridImage.bounds,
            textureParameters: { minFilter: "nearest", magFilter: "nearest" },
          })
        : null,
      new SolidPolygonLayer<ZoneDatum>({
        id: "zones",
        data: zones.filter((z) => z.kind !== "wall"),
        getPolygon: (z) => z.ring,
        getFillColor: (z) =>
          z.kind === "no_go" ? colours.zones.noGoFill : colours.zones.speedFill,
        pickable: !locked.has("no_go") || !locked.has("speed"),
        updateTriggers: { getFillColor: [colours] },
      }),
      new PathLayer<ZoneDatum, PathStyleExtensionProps<ZoneDatum>>({
        id: "walls",
        data: zones,
        getPath: (z) => z.ring,
        getColor: (z) =>
          isSelectedZone(z.id) || outlined.has(`zone:${z.id}`)
            ? colours.accent
            : z.kind === "speed"
              ? colours.zones.speedOutline
              : colours.zones.noGoOutline,
        getWidth: (z) => (isSelectedZone(z.id) ? 3 : 2),
        widthUnits: "pixels",
        getDashArray: [4, 3],
        dashJustified: true,
        extensions: [DASH],
        pickable: !locked.has("walls"),
        updateTriggers: { getColor: [colours, selection, outlined], getWidth: [selection] },
      }),
      new TextLayer<ZoneDatum>({
        id: "zone-labels",
        data: zones.filter((z) => z.label !== null && z.kind !== "wall"),
        getPosition: (z) => z.centre,
        getText: (z) => z.label ?? "",
        getSize: 12,
        sizeUnits: "pixels",
        getColor: colours.neutral,
        fontFamily: "Roboto Mono, monospace",
        updateTriggers: { getColor: [colours] },
      }),
      hidden.has("graph")
        ? null
        : new LineLayer<(typeof edges)[number]>({
            id: "edges",
            data: edges,
            getSourcePosition: (e) => [e.from?.x ?? 0, e.from?.y ?? 0],
            getTargetPosition: (e) => [e.to?.x ?? 0, e.to?.y ?? 0],
            getColor: (e) =>
              edgeSelected(e.a, e.b) ||
              outlined.has(`edge:${Math.min(e.a, e.b)}-${Math.max(e.a, e.b)}`)
                ? colours.accent
                : withAlpha(colours.neutral, 200),
            getWidth: (e) => (edgeSelected(e.a, e.b) ? 4 : e.blind ? 1 : 2),
            widthUnits: "pixels",
            pickable: !locked.has("graph"),
            updateTriggers: { getColor: [selection, colours, outlined], getWidth: [selection] },
          }),
      hidden.has("docks")
        ? null
        : new SolidPolygonLayer<{ id: number; x: number; y: number }>({
            id: "docks",
            data: doc.nodes.filter((n) => n.dock || n.id === 0),
            getPolygon: (n) => dockSquare(n.x, n.y, 7 * px),
            getFillColor: withAlpha(colours.neutral, 90),
            updateTriggers: { getPolygon: [px], getFillColor: [colours] },
          }),
      hidden.has("graph")
        ? null
        : new ScatterplotLayer<{ nodeId: number; x: number; y: number }>({
            id: "nodes",
            data: doc.nodes.map((n) => ({ nodeId: n.id, x: n.x, y: n.y })),
            getPosition: (n) => [n.x, n.y],
            getRadius: (n) => (nodeSelected(n.nodeId) ? 6 : 4),
            radiusUnits: "pixels",
            stroked: true,
            filled: true,
            getFillColor: (n) =>
              nodeSelected(n.nodeId) || outlined.has(`node:${n.nodeId}`)
                ? colours.accent
                : colours.free,
            getLineColor: (n) => (nodeSelected(n.nodeId) ? colours.accent : colours.neutral),
            getLineWidth: 1.5,
            lineWidthUnits: "pixels",
            pickable: !locked.has("graph"),
            updateTriggers: {
              getRadius: [selection, held],
              getFillColor: [selection, held, colours, outlined],
              getLineColor: [selection, held, colours],
            },
          }),
      hidden.has("notes")
        ? null
        : new SolidPolygonLayer<{ id: string; x: number; y: number }>({
            id: "notes",
            data: doc.notes,
            getPolygon: (n) => dockSquare(n.x, n.y, 4 * px),
            getFillColor: (n) =>
              selection?.kind === "note" && selection.id === n.id
                ? colours.accent
                : colours.neutral,
            pickable: !locked.has("notes"),
            updateTriggers: { getPolygon: [px], getFillColor: [selection, colours] },
          }),
      // F-15b (TP §3, §5): each capture step's ray from the node, 3 m, labelled
      // "Field of view unknown" at its far end; the selected POI's in accent.
      hidden.has("pois")
        ? null
        : new LineLayer<Ray>({
            id: "poi-rays",
            data: rays,
            getSourcePosition: (r) => r.from,
            getTargetPosition: (r) => r.to,
            getColor: (r) => (r.selected ? colours.accent : withAlpha(colours.neutral, 220)),
            getWidth: (r) => (r.selected ? 2 : 1),
            widthUnits: "pixels",
            updateTriggers: { getColor: [selection, colours], getWidth: [selection] },
          }),
      hidden.has("pois")
        ? null
        : new TextLayer<Ray>({
            id: "poi-ray-labels",
            data: rays,
            getPosition: (r) => r.to,
            getText: () => FOV_UNKNOWN,
            getSize: 11,
            sizeUnits: "pixels",
            getColor: (r) => (r.selected ? colours.accent : colours.neutral),
            getTextAnchor: (r) => (r.to[0] >= r.from[0] ? "start" : "end"),
            getAlignmentBaseline: "center",
            getPixelOffset: (r) => [r.to[0] >= r.from[0] ? 4 : -4, 0],
            fontFamily: "Roboto, sans-serif",
            updateTriggers: { getColor: [selection, colours] },
          }),
      // F-15b: POIs as 12 px diamonds beside their node, drawn as a grey outline (CLAUDE.md
      // §20.7: no result yet); the selected one filled in accent. The full diamond below stays
      // pickable with an all-but-transparent fill, and the outline is drawn over it.
      hidden.has("pois")
        ? null
        : new SolidPolygonLayer<PoiMark>({
            id: "pois",
            data: poiMarks,
            getPolygon: (p) => diamond(p.x, p.y, 6 * px),
            getFillColor: (p) =>
              selection?.kind === "poi" && selection.id === p.id
                ? colours.accent
                : withAlpha(colours.neutral, 1),
            pickable: !locked.has("pois"),
            updateTriggers: { getPolygon: [px], getFillColor: [selection, colours] },
          }),
      hidden.has("pois")
        ? null
        : new SolidPolygonLayer<PoiMark>({
            id: "poi-outlines",
            data: poiMarks,
            getPolygon: (p) => [diamond(p.x, p.y, 6 * px), diamond(p.x, p.y, 4.5 * px)],
            getFillColor: colours.neutral,
            updateTriggers: { getPolygon: [px], getFillColor: [colours] },
          }),
      measure.from !== null
        ? new LineLayer<{ from: [number, number]; to: [number, number] }>({
            id: "measure",
            data: [{ from: measure.from, to: measure.to ?? measure.from }],
            getSourcePosition: (m) => m.from,
            getTargetPosition: (m) => m.to,
            getColor: colours.accent,
            getWidth: 2,
            widthUnits: "pixels",
          })
        : null,
      drawing
        ? new EditableGeoJsonLayer({
            id: `draw-${drawKind}`,
            data: drawModes.data,
            mode: drawKind === "wall" ? drawModes.wall.mode : drawModes.polygon.mode,
            modeConfig: drawKind === "wall" ? drawModes.wall.config : drawModes.polygon.config,
            selectedFeatureIndexes: [],
            onEdit: ({
              editType,
              updatedData,
            }: {
              editType: string;
              updatedData: { features: { geometry: { coordinates: unknown } }[] };
            }) => {
              if (editType !== "addFeature") return;
              const geometry = updatedData.features.at(-1)?.geometry.coordinates;
              if (geometry === undefined) return;
              const coords = (
                drawKind === "wall" ? geometry : (geometry as number[][][])[0]
              ) as number[][];
              handlers.current.onDrawn(drawKind, coords);
            },
          })
        : null,
      ...(props.extraLayers ?? []),
    ];
    d.setProps({
      layers,
      viewState: view,
      controller: {
        dragRotate: false,
        doubleClickZoom: false,
        dragPan: tool !== "move" && !drawing,
      },
    });
  }, [
    view,
    px,
    gridImage,
    doc,
    tool,
    selection,
    hidden,
    locked,
    held,
    measure,
    colours,
    readOnly,
    props.outlined,
    props.extraLayers,
    drawModes,
  ]);

  if (!probe.webgl2) {
    return (
      <div className="flex min-h-80 items-center justify-center rounded-lg border border-hf-subtle bg-hf-raised p-6">
        <p role="status" className="text-body text-hf-secondary">
          This device cannot draw the map (WebGL2 is not available). The tables below edit the same
          data.
        </p>
      </div>
    );
  }

  const fit = () => {
    if (bounds !== null && size !== null) setView(fitView(bounds, size.width, size.height));
  };
  const zoomBy = (step: number) =>
    setView((v) => (v === null ? v : { ...v, zoom: ((v.zoom as number | undefined) ?? 0) + step }));

  return (
    <div className="relative min-h-96 flex-1 overflow-hidden rounded-lg border border-hf-subtle bg-hf-map-unknown">
      <div ref={host} role="img" aria-label={label} className="absolute inset-0" />
      <div className="absolute top-3 right-3 flex flex-col gap-2">
        <Button variant="secondary" icon={Plus} aria-label="Zoom in" onClick={() => zoomBy(1)} />
        <Button variant="secondary" icon={Minus} aria-label="Zoom out" onClick={() => zoomBy(-1)} />
        <Button variant="secondary" icon={Maximize} aria-label="Fit the map" onClick={fit} />
      </div>
    </div>
  );
}
