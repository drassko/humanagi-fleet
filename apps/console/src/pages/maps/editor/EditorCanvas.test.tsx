// Synthetic test data: a made-up two-node graph, not a real map (CLAUDE.md §5.2).
/**
 * The editor canvas with real deck.gl and the editable layers (F-15a plan items
 * 29 and 34): a polygon drawn by clicking at known map points reaches
 * `onDrawn` in map metres, snapped; a click picks a node; Escape-free. F-17a
 * plan item 17: a read-only canvas lets a POI be picked, draws extra layers and
 * lets nothing be drawn.
 */
import { OrthographicViewport } from "@deck.gl/core";
import type { MapDocument } from "@humanagi/shared/maps/editor";
import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { userEvent } from "vitest/browser";
import { fitView } from "../../../map/fit";
import { ThemeProvider } from "../../../shell/ThemeProvider";
import { aimRays, EditorCanvas, FOV_UNKNOWN, type EditorCanvasProps } from "./EditorCanvas";

let root: Root | undefined;
afterEach(() => {
  root?.unmount();
  root = undefined;
  document.body.replaceChildren();
});

const node = (id: number, x: number, y: number) => ({
  id,
  name: null,
  x,
  y,
  z: 0.4,
  zSource: "robot" as const,
  qW: 1,
  qX: 0,
  qY: 0,
  qZ: 0,
  dock: false,
});
const DOC: MapDocument = {
  nodes: [node(0, 0, 0), node(1, 10, 6)],
  edges: [{ a: 0, b: 1, speed: null, blind: false, direction: "both", costFactor: null }],
  zones: [],
  notes: [],
  pois: [],
  settings: { assumedRobotSpeedMps: 0.5 },
  extraKeys: [],
  header: { mapId: null, mapName: null, graphId: null, graphName: null },
};
const W = 800;
const H = 500;

function mount(over: Partial<EditorCanvasProps>) {
  const onDrawn = vi.fn();
  const onClick = vi.fn();
  const host = document.body.appendChild(document.createElement("div"));
  host.style.cssText = `position:absolute;left:0;top:0;width:${W}px;height:${H}px;display:flex`;
  root = createRoot(host);
  act(() => {
    root?.render(
      <StrictMode>
        <ThemeProvider>
          <EditorCanvas
            label="Editor canvas"
            grid={null}
            doc={DOC}
            tool="select"
            selection={null}
            hidden={new Set()}
            locked={new Set()}
            held={null}
            measure={{ from: null, to: null }}
            readOnly={false}
            onClick={onClick}
            onDrag={() => undefined}
            onDrawn={onDrawn}
            {...over}
          />
        </ThemeProvider>
      </StrictMode>,
    );
  });
  // The canvas fits the nodes' bounds into its box, as fitView does.
  const box = host.querySelector('[role="img"]') as HTMLElement;
  const view = fitView([0, 0, 10, 6], box.clientWidth, box.clientHeight);
  const viewport = new OrthographicViewport({
    ...view,
    width: box.clientWidth,
    height: box.clientHeight,
    flipY: false,
  });
  const screen = (x: number, y: number) => {
    const [sx, sy] = viewport.project([x, y]) as [number, number];
    return { x: sx, y: sy };
  };
  return { onDrawn, onClick, box, screen };
}

const tick = () => new Promise((r) => setTimeout(r, 150));

describe("the editor canvas", () => {
  it("hands a drawn polygon to onDrawn in map metres, snapped to the 0.05 m grid", async () => {
    const { onDrawn, box, screen } = mount({ tool: "draw-speed" });
    await tick();
    await tick();
    const canvas = box.querySelector("canvas") as HTMLCanvasElement;
    for (const [x, y] of [
      [3, 2],
      [6, 2],
      [6, 4],
      [3, 4],
      [3, 2],
    ] as const) {
      await userEvent.click(canvas, { position: screen(x, y) });
      await tick();
    }
    await vi.waitFor(() => expect(onDrawn).toHaveBeenCalled());
    const [kind, coords] = onDrawn.mock.calls[0] as [string, number[][]];
    expect(kind).toBe("speed");
    expect(coords[0]?.[0]).toBeCloseTo(3, 1);
    expect(coords[0]?.[1]).toBeCloseTo(2, 1);
    for (const [x, y] of coords) {
      expect(Math.abs((x ?? 0) * 20 - Math.round((x ?? 0) * 20))).toBeLessThan(1e-6);
      expect(Math.abs((y ?? 0) * 20 - Math.round((y ?? 0) * 20))).toBeLessThan(1e-6);
    }
  });
});

describe("aim rays (F-15b TP §3)", () => {
  const withPoi: MapDocument = {
    ...DOC,
    pois: [
      {
        id: "p1",
        nodeId: 0,
        name: "Pump P-101",
        sensorPlatformType: { id: "kit", major: 1 },
        aim: [
          { capture: ["thermal"] },
          { gimbal: { panDeg: 90, tiltDeg: 0 }, capture: ["thermal"] },
          { gimbal: { panDeg: 45, tiltDeg: 0 }, capture: [] },
        ],
        tasks: {},
      },
      {
        id: "p2",
        nodeId: 99,
        name: "No node",
        sensorPlatformType: null,
        aim: [{ capture: ["x"] }],
        tasks: {},
      },
    ],
  };

  it("draws one 3 m ray per capturing step at the pan in force, none for a POI off the graph", () => {
    const rays = aimRays(withPoi, null);
    expect(rays).toHaveLength(2);
    expect(rays[0]?.from).toEqual([0, 0]);
    expect(rays[0]?.to[0]).toBeCloseTo(3);
    expect(rays[0]?.to[1]).toBeCloseTo(0);
    // Pan 90° turns clockwise seen from above: from yaw 0 (+x) to -y.
    expect(rays[1]?.to[0]).toBeCloseTo(0);
    expect(rays[1]?.to[1]).toBeCloseTo(-3);
    expect(rays.every((r) => !r.selected)).toBe(true);
  });

  it("marks the selected POI's rays, which the canvas draws and labels in accent", () => {
    expect(aimRays(withPoi, { kind: "poi", id: "p1" }).every((r) => r.selected)).toBe(true);
    expect(FOV_UNKNOWN).toBe("Field of view unknown");
  });
});

describe("the route planner's use of the canvas (F-17a TP §7)", () => {
  it("lets a POI be picked while read-only with every other layer locked", async () => {
    const POI = "7b000000-0000-4000-8000-000000000001";
    const { ScatterplotLayer } = await import("@deck.gl/layers");
    const extra = new ScatterplotLayer<{ p: [number, number] }>({
      id: "route-stops",
      data: [{ p: [5, 3] }],
      getPosition: (d) => d.p,
      getRadius: 10,
      radiusUnits: "pixels",
    });
    const { onClick, box, screen } = mount({
      doc: {
        ...DOC,
        pois: [{ id: POI, nodeId: 0, name: "Pump", sensorPlatformType: null, aim: [], tasks: {} }],
      },
      readOnly: true,
      locked: new Set(["graph", "walls", "no_go", "speed", "docks", "notes"]),
      extraLayers: [extra],
    });
    await tick();
    await tick();
    const canvas = box.querySelector("canvas") as HTMLCanvasElement;
    // The POI's diamond sits 10 px off its node, away from the zoom buttons in the top right.
    const view = fitView([0, 0, 10, 6], box.clientWidth, box.clientHeight);
    const px = 1 / 2 ** (view.zoom as number);
    // deck.gl picks only once the layer is drawn, which can lag under a loaded test run: click
    // again until the pick lands (the assertion is unchanged).
    await vi.waitFor(
      async () => {
        await userEvent.click(canvas, { position: screen(10 * px, 10 * px) });
        expect(
          onClick.mock.calls.some(([e]) => (e as { pick: { poiId?: string } }).pick.poiId === POI),
        ).toBe(true);
      },
      { timeout: 10_000, interval: 250 },
    );
  });

  it("draws the extra layers above the map's own", async () => {
    const { ScatterplotLayer } = await import("@deck.gl/layers");
    const drawn = vi.fn();
    class SpyLayer extends ScatterplotLayer<{ p: [number, number] }> {
      static override layerName = "SpyLayer";
      override draw(opts: Parameters<InstanceType<typeof ScatterplotLayer>["draw"]>[0]): void {
        drawn();
        super.draw(opts);
      }
    }
    const extra = new SpyLayer({
      id: "route-path",
      data: [{ p: [5, 3] }],
      getPosition: (d) => d.p,
      getRadius: 10,
      radiusUnits: "pixels",
    });
    mount({ readOnly: true, extraLayers: [extra] });
    await vi.waitFor(() => expect(drawn).toHaveBeenCalled());
  });

  it("lets nothing be drawn while read-only", async () => {
    const { onDrawn, box, screen } = mount({ tool: "draw-speed", readOnly: true });
    await tick();
    await tick();
    const canvas = box.querySelector("canvas") as HTMLCanvasElement;
    // The same clicks that draw a polygon when the canvas is editable (above).
    for (const [x, y] of [
      [3, 2],
      [6, 2],
      [6, 4],
      [3, 4],
      [3, 2],
    ] as const) {
      await userEvent.click(canvas, { position: screen(x, y) });
      await tick();
    }
    await tick();
    expect(onDrawn).not.toHaveBeenCalled();
  });
});
