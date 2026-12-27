// Synthetic test data: a made-up graph and robots, not a real map (CLAUDE.md §5.2).
/**
 * MapView with deck.gl mocked (F-14a plan item 40): the no-WebGL2 message, the
 * zoom buttons reachable by keyboard, Escape clears the selection, and the
 * layers handed to deck.gl (markers only for robots on the Map). F-14b: the
 * stop and named-node layers, the node label on hover and selection, and the
 * click routing (a node pick to the node, a robot pick to the robot).
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { ThemeProvider } from "../shell/ThemeProvider";
import { MapView, type MapRobot } from "./MapView";
import type { Track } from "./pose-store";

const decks = vi.hoisted(() => [] as { props: Record<string, unknown>; finalized: boolean }[]);

vi.mock("@deck.gl/core", () => {
  class Deck {
    readonly record: { props: Record<string, unknown>; finalized: boolean };
    constructor(props: Record<string, unknown>) {
      this.record = { props: { ...props }, finalized: false };
      decks.push(this.record);
    }
    setProps(props: Record<string, unknown>) {
      Object.assign(this.record.props, props);
    }
    finalize() {
      this.record.finalized = true;
    }
  }
  class OrthographicView {
    constructor(readonly props: unknown) {}
  }
  class OrthographicViewport {
    project([x, y]: number[]) {
      return [x ?? 0, y ?? 0];
    }
  }
  return { Deck, OrthographicView, OrthographicViewport };
});
vi.mock("@deck.gl/layers", () => {
  const layer = (kind: string) =>
    class {
      readonly kind = kind;
      constructor(readonly props: { id: string; data?: unknown[] }) {}
    };
  return {
    BitmapLayer: layer("bitmap"),
    LineLayer: layer("line"),
    PathLayer: layer("path"),
    ScatterplotLayer: layer("scatter"),
    SolidPolygonLayer: layer("polygon"),
    TextLayer: layer("text"),
  };
});

const R1 = "7b000000-0000-4000-8000-000000000001";
const R2 = "7b000000-0000-4000-8000-000000000002";
const ROBOTS: MapRobot[] = [
  { id: R1, name: "Q-01", status: "navigating", offline: false, error: false },
  { id: R2, name: "Q-02", status: "idle", offline: false, error: false },
];
const track = (robotId: string, onMap: boolean): Track => ({
  robotId,
  topSpeedMps: null,
  latest: {
    at: 0,
    frame: "map",
    x: 1,
    y: 2,
    heading: 0,
    confidence: 0.9,
    mapVersion: 0,
    basis: "assumed",
    onMap,
    ...(onMap ? {} : { reason: "replaced_map" as const }),
  },
  points: [
    { t: 0, x: 0, y: 0 },
    { t: 1000, x: 1, y: 2 },
  ],
});
const TRACKS = new Map([
  [R1, track(R1, true)],
  [R2, track(R2, false)],
]);
const GRAPH = {
  nodes: [
    { id: 0, x: 0, y: 0 },
    { id: 1, x: 4, y: 0 },
  ],
  edges: [{ a: 0, b: 1, blind: true }],
};

/** One probe for every render, as the page's default is. */
const PROBE = () => ({ webgl2: true, maxTextureSize: 4096 });

let root: Root | undefined;
afterEach(() => {
  root?.unmount();
  root = undefined;
  decks.length = 0;
  document.body.replaceChildren();
});

function mount(props: Partial<Parameters<typeof MapView>[0]> = {}) {
  const onSelect = vi.fn();
  const container = document.body.appendChild(document.createElement("div"));
  container.style.height = "400px";
  container.style.display = "flex";
  root = createRoot(container);
  act(() => {
    root?.render(
      <ThemeProvider>
        <MapView
          label="Map of site A"
          grid={null}
          graph={GRAPH}
          tracks={TRACKS}
          robots={ROBOTS}
          selected={null}
          onSelect={onSelect}
          probe={PROBE}
          {...props}
        />
      </ThemeProvider>,
    );
  });
  return { onSelect };
}

type Layer = { kind: string; props: { id: string; data?: unknown[] } };
const layers = () => (decks[0]?.props["layers"] ?? []) as (Layer | null)[];
const layer = (id: string) => layers().find((l) => l?.props.id === id);

describe("MapView (F-14a)", () => {
  it("says the device cannot draw the map without WebGL2, and starts no deck.gl", async () => {
    mount({ probe: () => ({ webgl2: false, maxTextureSize: 0 }) });
    await expect
      .element(page.getByText("This device cannot draw the map (WebGL2 is not available)."))
      .toBeVisible();
    expect(decks).toHaveLength(0);
  });

  it("draws only robots on the Map, their paths, and blind edges as dashes", async () => {
    mount();
    await vi.waitFor(() => expect(layer("bodies")?.props.data).toHaveLength(1));
    expect(layer("paths")?.props.data).toHaveLength(1);
    // A 4 m blind edge in dashes of 0.4 m every 0.8 m.
    expect(layer("graph")?.props.data).toHaveLength(5);
  });

  it("dashes a blind edge along its whole length, even when it is not a whole number of dashes", async () => {
    mount({
      graph: {
        nodes: [
          { id: 0, x: 0, y: 0 },
          { id: 1, x: 0, y: 1.5 },
        ],
        edges: [{ a: 0, b: 1, blind: true }],
      },
    });
    await vi.waitFor(() => expect(layer("graph")?.props.data).toHaveLength(2));
    const dashes = layer("graph")?.props.data as { to: [number, number] }[];
    expect(dashes.at(-1)?.to[1]).toBeCloseTo(1.2);
    expect(layer("grid")).toBeUndefined();
  });

  it("reaches the zoom buttons by keyboard", async () => {
    mount();
    await userEvent.tab();
    await expect.element(page.getByRole("button", { name: "Zoom in" })).toHaveFocus();
    await userEvent.tab();
    await expect.element(page.getByRole("button", { name: "Zoom out" })).toHaveFocus();
    await userEvent.tab();
    await expect.element(page.getByRole("button", { name: "Fit the map" })).toHaveFocus();
  });

  it("clears the selection on Escape, and shows the selected robot's label and popover", async () => {
    const { onSelect } = mount({ selected: R1, popover: <p>Popover of Q-01</p> });
    await expect.element(page.getByText("Popover of Q-01")).toBeVisible();
    await expect.element(page.getByText("Q-01", { exact: true })).toBeVisible();
    await userEvent.keyboard("{Escape}");
    expect(onSelect).toHaveBeenCalledWith(null);
  });

  it("selects the robot deck.gl picks, and clears on an empty click", async () => {
    const { onSelect } = mount();
    await vi.waitFor(() => expect(decks).toHaveLength(1));
    const onClick = decks[0]?.props["onClick"] as (info: { object?: { id?: string } }) => void;
    onClick({ object: { id: R1 } });
    onClick({});
    expect(onSelect.mock.calls).toEqual([[R1], [null]]);
  });

  it("paints the grid once: a new grid object with the same values keeps the same image", async () => {
    const codes = { width: 2, height: 1, codes: new Uint8Array([0, 100]), factor: 1 };
    const grid = () => ({ codes, resolutionM: 0.05, originX: 0, originY: 0 });
    mount({ grid: grid() });
    await vi.waitFor(() => expect(layer("grid")).toBeDefined());
    const image = (layer("grid")?.props as { image?: unknown }).image;
    act(() => {
      root?.render(
        <ThemeProvider>
          <MapView
            label="Map of site A"
            grid={grid()}
            graph={GRAPH}
            tracks={TRACKS}
            robots={ROBOTS}
            selected={null}
            onSelect={() => undefined}
            probe={PROBE}
          />
        </ThemeProvider>,
      );
    });
    await vi.waitFor(() => expect(layer("grid")).toBeDefined());
    expect((layer("grid")?.props as { image?: unknown }).image).toBe(image);
  });

  it("draws stops and named nodes, and labels the selected node (F-14b)", async () => {
    mount({
      stops: [{ id: "s1", x: 2, y: 1 }],
      nodes: [{ id: 1, x: 4, y: 0, name: "Pump hall" }],
      selectedNode: 1,
    });
    await vi.waitFor(() => expect(layer("stops")?.props.data).toHaveLength(1));
    expect(layer("stops")?.kind).toBe("polygon");
    expect(layer("nodes")?.kind).toBe("scatter");
    expect(layer("nodes")?.props.data).toEqual([{ nodeId: 1, x: 4, y: 0 }]);
    await expect.element(page.getByText("Pump hall")).toBeVisible();
  });

  it("draws no stop or node layer without stops or named nodes (F-14b)", async () => {
    mount();
    await vi.waitFor(() => expect(layer("bodies")).toBeDefined());
    expect(layer("stops")).toBeUndefined();
    expect(layer("nodes")).toBeUndefined();
  });

  it("routes a node pick to the node and a robot pick to the robot, and labels a hovered node (F-14b)", async () => {
    const onNodeSelect = vi.fn();
    const { onSelect } = mount({
      nodes: [{ id: 1, x: 4, y: 0, name: "Pump hall" }],
      onNodeSelect,
    });
    await vi.waitFor(() => expect(decks).toHaveLength(1));
    type Info = { layer?: { id: string }; object?: { id?: string; nodeId?: number } };
    const onClick = decks[0]?.props["onClick"] as (info: Info) => void;
    const onHover = decks[0]?.props["onHover"] as (info: Info) => void;
    act(() => onClick({ layer: { id: "nodes" }, object: { nodeId: 1 } }));
    act(() => onClick({ layer: { id: "bodies" }, object: { id: R1 } }));
    expect(onNodeSelect.mock.calls).toEqual([[1]]);
    expect(onSelect.mock.calls).toEqual([[R1]]);
    expect(page.getByText("Pump hall").elements()).toHaveLength(0);
    act(() => onHover({ layer: { id: "nodes" }, object: { nodeId: 1 } }));
    await expect.element(page.getByText("Pump hall")).toBeVisible();
    act(() => onHover({}));
    await vi.waitFor(() => expect(page.getByText("Pump hall").elements()).toHaveLength(0));
  });

  it("draws the version's zones, docks and notes, and labels a hovered note (F-15a)", async () => {
    mount({
      overlay: {
        zones: [
          {
            id: "z1",
            kind: "speed",
            geometry: {
              type: "Polygon",
              coordinates: [
                [
                  [0, 0],
                  [2, 0],
                  [2, 2],
                  [0, 0],
                ],
              ],
            },
            speedLimitMps: 0.3,
            zMin: null,
            zMax: null,
            name: null,
          },
          {
            id: "w1",
            kind: "wall",
            geometry: {
              type: "LineString",
              coordinates: [
                [3, 0],
                [3, 2],
              ],
            },
            speedLimitMps: null,
            zMin: null,
            zMax: null,
            name: null,
          },
        ],
        docks: [{ id: 4, x: 1, y: 1 }],
        notes: [{ id: "n1", x: 5, y: 5, text: "Door sticks" }],
        pois: [{ id: "p1", name: "Pump P-101", nodeId: 4, x: 1, y: 1 }],
      },
    });
    await vi.waitFor(() => expect(layer("zones")).toBeDefined());
    expect(layer("zones")?.props.data).toHaveLength(1);
    expect(layer("zone-outlines")?.props.data).toHaveLength(2);
    expect(layer("zone-labels")?.props.data).toHaveLength(1);
    expect(layer("docks")?.props.data).toHaveLength(1);
    expect(layer("notes")?.props.data).toHaveLength(1);
    type Info = { layer?: { id: string }; object?: { noteId?: string } };
    const onHover = decks[0]?.props["onHover"] as (info: Info) => void;
    act(() => onHover({ layer: { id: "notes" }, object: { noteId: "n1" } }));
    await expect.element(page.getByText("Door sticks")).toBeVisible();
    act(() => onHover({}));
    await vi.waitFor(() => expect(page.getByText("Door sticks").elements()).toHaveLength(0));
    // F-15b: a POI diamond, labelled on hover and while selected; a second click clears it.
    expect(layer("pois")?.props.data).toHaveLength(1);
    const poiHover = decks[0]?.props["onHover"] as (info: {
      layer?: { id: string };
      object?: { id?: string };
    }) => void;
    act(() => poiHover({ layer: { id: "pois" }, object: { id: "p1" } }));
    await expect.element(page.getByText("Pump P-101")).toBeVisible();
    act(() => poiHover({}));
    await vi.waitFor(() => expect(page.getByText("Pump P-101").elements()).toHaveLength(0));
    const onClick = decks[0]?.props["onClick"] as (info: {
      layer?: { id: string };
      object?: { id?: string };
    }) => void;
    act(() => onClick({ layer: { id: "pois" }, object: { id: "p1" } }));
    await expect.element(page.getByText("Pump P-101")).toBeVisible();
    act(() => onClick({ layer: { id: "pois" }, object: { id: "p1" } }));
    await vi.waitFor(() => expect(page.getByText("Pump P-101").elements()).toHaveLength(0));
  });

  it("ends deck.gl when it unmounts", async () => {
    mount();
    await vi.waitFor(() => expect(decks).toHaveLength(1));
    act(() => root?.unmount());
    root = undefined;
    expect(decks[0]?.finalized).toBe(true);
  });
});
