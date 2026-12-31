// Synthetic test data: a made-up three-node graph, zones and people, not a real
// map (CLAUDE.md §5.2). The editor's logic on real maps is tested in
// packages/shared/src/maps/editor.
/**
 * The map editor page (F-15a plan item 37), with its canvas stubbed (deck.gl
 * draws nothing in these tests; the canvas's props are driven directly): a
 * speed zone's compiled speed, the blind confirmation, blocking and inherited
 * findings in the publish dialog, a take-over on a refused save, keyboard
 * reach for every tool, the table twins, and axe in both themes.
 */
import { personaById } from "@humanagi/shared/access/fixtures";
import type { DocZone, MapDocument } from "@humanagi/shared/maps/editor";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { productionFeatures } from "../../../features";
import { expectNoAxeViolations } from "../../../test/axe";
import { problem, stubApi } from "../../../test/fake-api";
import { renderApp, unmountApp } from "../../../test/render-app";
import { A2W_KIT, MAP_CURRENT, SITE_A, SITES, VERSION_2 } from "../fixtures/synthetic/maps";
import type { EditorCanvasProps } from "./EditorCanvas";

const canvas = vi.hoisted(() => ({ props: null as EditorCanvasProps | null }));
vi.mock("./EditorCanvas", () => ({
  EditorCanvas: (props: EditorCanvasProps) => {
    canvas.props = props;
    return <div role="img" aria-label={props.label} />;
  },
}));

const persona = (id: string) => {
  const p = personaById(id);
  if (p === undefined) throw new Error("persona");
  return p.me;
};
const admin = () => persona("tenant-admin");

const node = (id: number, x: number, name: string | null = null) => ({
  id,
  name,
  x,
  y: 0,
  z: 0.4,
  zSource: "robot" as const,
  qW: 1,
  qX: 0,
  qY: 0,
  qZ: 0,
  dock: false,
});
const edge = (a: number, b: number) => ({
  a,
  b,
  speed: null,
  blind: false,
  direction: "both" as const,
  costFactor: null,
});
const SPEED_ZONE: DocZone = {
  id: "6f000000-0000-4000-8000-000000000001",
  kind: "speed",
  geometry: {
    type: "Polygon",
    coordinates: [
      [
        [2.5, -1],
        [3.5, -1],
        [3.5, 1],
        [2.5, 1],
        [2.5, -1],
      ],
    ],
  },
  speedLimitMps: 0.3,
  zMin: null,
  zMax: null,
  name: "Corridor",
};
const NO_GO: DocZone = {
  id: "6f000000-0000-4000-8000-000000000002",
  kind: "no_go",
  geometry: {
    type: "Polygon",
    coordinates: [
      [
        [1.5, -0.5],
        [2.5, -0.5],
        [2.5, 0.5],
        [1.5, 0.5],
        [1.5, -0.5],
      ],
    ],
  },
  speedLimitMps: null,
  zMin: null,
  zMax: null,
  name: "Pit",
};

function documentOf(over: Partial<MapDocument> = {}): MapDocument {
  return {
    nodes: [node(0, 0, "home"), node(1, 2), node(2, 4)],
    edges: [edge(0, 1), edge(1, 2)],
    zones: [],
    notes: [],
    pois: [],
    settings: { assumedRobotSpeedMps: 0.5 },
    extraKeys: [],
    header: { mapId: null, mapName: null, graphId: null, graphName: null },
    ...over,
  };
}

const graphOf = (doc: MapDocument) => ({
  nodes: doc.nodes.map((n) => ({
    id: n.id,
    name: n.name,
    x: n.x,
    y: n.y,
    z: n.z,
    heading: 0,
    qw: n.qW,
    qx: n.qX,
    qy: n.qY,
    qz: n.qZ,
    neighbors: [],
    dock: n.dock,
    zSource: n.zSource,
  })),
  edges: doc.edges.map((e) => ({ ...e, lengthM: 2 })),
  settings: doc.settings,
  header: doc.header,
  extraKeys: [],
});

const MAPS = {
  currentMapId: MAP_CURRENT,
  maps: [
    {
      id: MAP_CURRENT,
      robotMapId: null,
      robotGraphId: null,
      replacedBy: null,
      currentVersion: 2,
      versions: [
        {
          number: 2,
          origin: "import",
          note: null,
          createdAt: "2026-12-23T09:00:00.000Z",
          createdBy: admin().person.id,
        },
      ],
    },
  ],
};

function routes(
  draftDoc: MapDocument,
  baseDoc: MapDocument = documentOf(),
  extra: Parameters<typeof stubApi>[0] = {},
) {
  const draft = {
    mapId: MAP_CURRENT,
    baseVersion: 2,
    isRollback: false,
    revision: 1,
    state: "editing",
    holder: { personId: admin().person.id, name: "Ada" },
    leaseExpiresAt: "2026-12-26T12:00:00.000Z",
    fencing: 1,
    document: draftDoc,
  };
  return stubApi({
    "GET /v1/sites": () => ({ body: SITES }),
    [`GET /v1/sites/${SITE_A}/maps`]: () => ({ body: MAPS }),
    [`GET /v1/sites/${SITE_A}/map-versions/2`]: () => ({ body: { ...VERSION_2, grid: null } }),
    [`GET /v1/sites/${SITE_A}/map-versions/2/graph`]: () => ({ body: graphOf(baseDoc) }),
    [`GET /v1/sites/${SITE_A}/map-versions/2/zones`]: () => ({ body: { items: baseDoc.zones } }),
    [`GET /v1/sites/${SITE_A}/map-versions/2/notes`]: () => ({ body: { items: [] } }),
    // F-15b: the base's POIs and the kits aims can use.
    [`GET /v1/sites/${SITE_A}/map-versions/2/pois`]: () => ({ body: { items: [] } }),
    [`GET /v1/sites/${SITE_A}/sensor-platform-types`]: () => ({ body: { items: [A2W_KIT] } }),
    [`POST /v1/sites/${SITE_A}/maps/${MAP_CURRENT}/draft`]: () => ({ status: 201, body: draft }),
    [`POST /v1/sites/${SITE_A}/maps/${MAP_CURRENT}/draft/ids`]: () => ({
      body: { first: 5000, count: 50 },
    }),
    [`POST /v1/sites/${SITE_A}/maps/${MAP_CURRENT}/draft/lease`]: () => ({
      body: { leaseExpiresAt: draft.leaseExpiresAt },
    }),
    [`PUT /v1/sites/${SITE_A}/maps/${MAP_CURRENT}/draft`]: () => ({ body: { revision: 2 } }),
    ...extra,
  });
}

const open = async () => {
  renderApp({ path: `/maps/${SITE_A}/edit`, me: admin(), features: productionFeatures });
  await expect.element(page.getByRole("heading", { name: "Edit map · Plant North" })).toBeVisible();
  await expect.element(page.getByText("You hold the draft", { exact: false })).toBeVisible();
};

afterEach(() => {
  unmountApp();
  vi.restoreAllMocks();
  canvas.props = null;
});

for (const theme of ["dark", "light"] as const) {
  describe(`the map editor (${theme})`, () => {
    beforeEach(() => {
      document.documentElement.dataset.theme = theme;
    });

    it("shows a speed zone's compiled speed in the edge table, with axe clean", async () => {
      routes(documentOf({ zones: [SPEED_ZONE] }));
      await open();
      await page.getByRole("tab", { name: /Edges/ }).click();
      await expect
        .element(page.getByRole("cell", { name: "Written to the graph file · m/s" }))
        .toBeVisible();
      await expect.element(page.getByRole("cell", { name: "0.3" }).first()).toBeVisible();
      await expectNoAxeViolations();
    });
  });
}

describe("the map editor's safeguards and findings", () => {
  beforeEach(() => {
    document.documentElement.dataset.theme = "dark";
  });

  it("asks to confirm turning obstacle avoidance off", async () => {
    routes(documentOf());
    await open();
    await page.getByRole("tab", { name: /Edges/ }).click();
    await page.getByRole("button", { name: "Select edge 0–1" }).click();
    await page.getByRole("checkbox", { name: "Obstacle avoidance off (blind)" }).click();
    await expect
      .element(page.getByRole("alertdialog", { name: "Turn obstacle avoidance off on edge 0–1?" }))
      .toBeVisible();
    await expect
      .element(page.getByText("Obstacle avoidance is off on this edge.", { exact: false }))
      .toBeVisible();
  });

  it("keeps Publish disabled with the reason while a finding blocks", async () => {
    routes(documentOf({ zones: [NO_GO] }));
    await open();
    await expect.element(page.getByText("Node 1 is inside Pit.")).toBeVisible();
    await page.getByRole("button", { name: "Publish to hand over" }).first().click();
    const dialog = page.getByRole("dialog", { name: "Publish to hand over" });
    await expect.element(dialog).toBeVisible();
    await expect
      .element(dialog.getByRole("button", { name: "Publish to hand over" }))
      .toHaveAttribute("aria-disabled", "true");
  });

  it("publishes once every inherited finding is acknowledged", async () => {
    const island = documentOf({ nodes: [...documentOf().nodes, node(3, 10)] });
    const api = routes(island, island, {
      [`POST /v1/sites/${SITE_A}/maps/${MAP_CURRENT}/draft/publish`]: () => ({
        status: 202,
        body: {
          publishId: "9a000000-0000-4000-8000-000000000001",
          versionId: "9a000000-0000-4000-8000-000000000002",
        },
      }),
      [`GET /v1/sites/${SITE_A}/map-publishes/9a000000-0000-4000-8000-000000000001`]: () => ({
        body: {
          id: "9a000000-0000-4000-8000-000000000001",
          state: "committed",
          versionNumber: 3,
          failureReason: null,
          failureDetail: null,
          findings: [],
        },
      }),
    });
    await open();
    await page.getByRole("button", { name: "Publish to hand over" }).first().click();
    const dialog = page.getByRole("dialog", { name: "Publish to hand over" });
    await expect
      .element(dialog.getByRole("button", { name: "Publish to hand over" }))
      .toHaveAttribute("aria-disabled", "true");
    await dialog.getByRole("checkbox", { name: /Acknowledge: Node 3 isn't connected/ }).click();
    await expectNoAxeViolations();
    await dialog.getByRole("button", { name: "Publish to hand over" }).click();
    await vi.waitFor(() => {
      const sent = api.calls.find((c) => c.method === "POST" && c.path.endsWith("/draft/publish"));
      expect(sent?.body).toMatchObject({ fencing: 1, acknowledged: ["island:node:3"] });
    });
    await expect
      .element(page.getByText("Published as version 3.", { exact: false }), { timeout: 10_000 })
      .toBeVisible();
  });

  it("turns read-only with the reason when a save is refused after a take-over", async () => {
    routes(documentOf(), documentOf(), {
      [`PUT /v1/sites/${SITE_A}/maps/${MAP_CURRENT}/draft`]: () => problem("draft-taken-over", 409),
    });
    await open();
    await page.getByRole("button", { name: "Select node 2" }).click();
    await page.getByRole("textbox", { name: "Name" }).fill("dock-a");
    await expect
      .element(page.getByText("Someone took over this draft.", { exact: false }), { timeout: 6000 })
      .toBeVisible();
    await expect.element(page.getByRole("button", { name: "Take over" })).toBeVisible();
  });

  it("offers a site manager no take-over of someone else's live lease, but a lapsed one", async () => {
    const heldBy = (leaseExpiresAt: string) => ({
      [`POST /v1/sites/${SITE_A}/maps/${MAP_CURRENT}/draft`]: () => ({
        status: 201,
        body: {
          mapId: MAP_CURRENT,
          baseVersion: 2,
          isRollback: false,
          revision: 1,
          state: "editing",
          holder: { personId: admin().person.id, name: "Ada" },
          leaseExpiresAt,
          fencing: 1,
          document: documentOf(),
        },
      }),
    });
    routes(documentOf(), documentOf(), heldBy(new Date(Date.now() + 60_000).toISOString()));
    renderApp({
      path: `/maps/${SITE_A}/edit`,
      me: persona("site-manager"),
      features: productionFeatures,
    });
    await expect
      .element(page.getByText("Ada holds the draft. It's read-only for you."))
      .toBeVisible();
    await expect.element(page.getByRole("button", { name: "Take over" })).not.toBeInTheDocument();
    unmountApp();

    routes(documentOf(), documentOf(), heldBy(new Date(Date.now() - 60_000).toISOString()));
    renderApp({
      path: `/maps/${SITE_A}/edit`,
      me: persona("site-manager"),
      features: productionFeatures,
    });
    await expect.element(page.getByRole("button", { name: "Take over" })).toBeVisible();
  });

  it("edits the same data from the tables as on the map, and adds a node where the canvas is clicked", async () => {
    const api = routes(documentOf());
    await open();
    await page.getByRole("button", { name: "Select node 1" }).click();
    await page.getByRole("textbox", { name: "Name" }).fill("bay");
    await expect.element(page.getByRole("cell", { name: "bay" })).toBeVisible();
    await page.getByRole("button", { name: "Add node" }).click();
    await vi.waitFor(() => expect(canvas.props?.tool).toBe("add-node"));
    canvas.props?.onClick({ x: 6, y: 0, pick: { layer: null } });
    await expect.element(page.getByRole("cell", { name: "5000" })).toBeVisible();
    await vi.waitFor(
      () =>
        expect(api.calls.some((c) => c.method === "PUT" && c.path.endsWith("/draft"))).toBe(true),
      { timeout: 6000 },
    );
  });

  it("adds POIs from named nodes, lists them, and makes a POI on a clicked node (F-15b CUJ 1)", async () => {
    const api = routes(
      documentOf({ nodes: [node(0, 0, "home"), node(1, 2, "asset-01"), node(2, 4)] }),
    );
    await open();
    await page.getByRole("button", { name: "Add POIs from named nodes" }).click();
    await page.getByRole("checkbox", { name: "Add node 1 asset-01" }).click();
    await page.getByRole("button", { name: "Add 1 POI" }).click();
    await page.getByRole("tab", { name: /POIs/ }).click();
    await expect.element(page.getByRole("cell", { name: "asset-01" })).toBeVisible();
    await page.getByRole("button", { name: "Select POI" }).click();
    await expect
      .element(
        page.getByRole("region", { name: "Properties" }).getByText("No aim yet", { exact: false }),
      )
      .toBeVisible();
    await page.getByRole("button", { name: "Make POI" }).click();
    await vi.waitFor(() => expect(canvas.props?.tool).toBe("make-poi"));
    canvas.props?.onClick({ x: 4, y: 0, pick: { layer: "node", nodeId: 2 } });
    await expect.element(page.getByRole("cell", { name: "Node 2" })).toBeVisible();
    await vi.waitFor(
      () =>
        expect(
          api.calls.some(
            (c) =>
              c.method === "PUT" &&
              c.path.endsWith("/draft") &&
              (c.body as { document: { pois: unknown[] } }).document.pois.length === 2,
          ),
        ).toBe(true),
      { timeout: 6000 },
    );
  });

  it("says when unticking a capture removes its settings, and undo brings them back (F-15d CUJ 3)", async () => {
    const poi = {
      id: "7a000000-0000-4000-8000-000000000001",
      nodeId: 1,
      name: "Burner pipe",
      sensorPlatformType: { id: A2W_KIT.id, major: 1 },
      aim: [{ capture: ["thermal"] }],
      tasks: { thermal: { action: "capture", params: { emissivity: 0.85 } } },
    };
    routes(
      documentOf({ nodes: [node(0, 0, "home"), node(1, 2, "asset-01"), node(2, 4)], pois: [poi] }),
    );
    await open();
    await page.getByRole("tab", { name: /POIs/ }).click();
    await page.getByRole("button", { name: "Select POI" }).click();
    await expect.element(page.getByText("Changed from default (0.95)")).toBeVisible();
    await page.getByRole("checkbox", { name: "Step 1 captures with thermal" }).click();
    const notice = page.getByText("Thermal capture settings removed. Undo brings them back.");
    await expect.element(notice).toBeVisible();
    await page.getByRole("button", { name: "Undo" }).click();
    await expect.element(page.getByText("Changed from default (0.95)")).toBeVisible();
    expect(notice.elements()).toHaveLength(0);
  });

  it("reaches every tool by keyboard, and marks the one in use", async () => {
    routes(documentOf());
    await open();
    const toolbar = page.getByRole("toolbar", { name: "Editing tools" });
    for (const name of [
      "Select",
      "Move",
      "Add node",
      "Connect",
      "Draw wall",
      "Draw no-go zone",
      "Draw speed zone",
      "Add note",
      "Make POI",
      "Measure",
    ]) {
      const button = toolbar.getByRole("button", { name });
      (button.element() as HTMLElement).focus();
      await userEvent.keyboard("{Enter}");
      await expect.element(button).toHaveAttribute("aria-pressed", "true");
    }
  });
});
