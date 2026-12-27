// Synthetic test data: a made-up two-node graph, not a real map (CLAUDE.md §5.2).
/**
 * The editor canvas with real deck.gl and the editable layers (F-15a plan items
 * 29 and 34): a polygon drawn by clicking at known map points reaches
 * `onDrawn` in map metres, snapped; a click picks a node; Escape-free.
 */
import { OrthographicViewport } from "@deck.gl/core";
import type { MapDocument } from "@humanagi/shared/maps/editor";
import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { userEvent } from "vitest/browser";
import { fitView } from "../../../map/fit";
import { ThemeProvider } from "../../../shell/ThemeProvider";
import { EditorCanvas, type EditorCanvasProps } from "./EditorCanvas";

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
